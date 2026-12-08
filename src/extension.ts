import * as vscode from 'vscode';
import {
  Jupyter,
  JupyterServer,
  JupyterServerCommand,
  JupyterServerConnectionInformation,
} from '@vscode/jupyter-extension';
import { KaggleApiError, KaggleClient, KaggleKernelSummary, KaggleSessionConnection } from './kaggleClient';
import {
  SshTunnelSession,
  ensureLocalSshKey,
  ensureLocalZrokBinary,
  ensureLocalZrokEnabled,
  provisionRemoteSshAndZrok,
  startLocalZrokTunnel,
} from './sshManager';

const SECRET_TOKEN_KEY = 'kaggleRemoteKernel.apiToken';
const SECRET_ZROK_KEY = 'kaggleRemoteKernel.zrokToken';
const CACHE_KERNELS_KEY = 'kaggleRemoteKernel.cachedKernels';
const LAST_SESSION_KEY = 'kaggleRemoteKernel.lastSessionConfig';
const PERSISTED_SESSIONS_KEY = 'kaggleRemoteKernel.persistedSessions';

interface ActiveSession {
  server: JupyterServer;
  connection: KaggleSessionConnection;
}

interface LastSessionConfig {
  slug: string;
  machineShape: string;
}

function buildConnectionInfo(connection: KaggleSessionConnection): JupyterServerConnectionInformation {
  const normalizedBase = connection.jupyterUrl.replace(/\/+$/, '') + '/';
  return {
    baseUrl: vscode.Uri.parse(normalizedBase),
  };
}

function slugifyTitle(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const jupyterExt = vscode.extensions.getExtension<Jupyter>('ms-toolsai.jupyter');
  if (!jupyterExt) {
    vscode.window.showErrorMessage(
      'Kaggle Remote Kernel requires the ms-toolsai.jupyter extension.'
    );
    return;
  }

  const jupyterApi = jupyterExt.isActive ? jupyterExt.exports : await jupyterExt.activate();
  const activeSessions = new Map<string, ActiveSession>();
  const activeTunnels = new Map<string, SshTunnelSession>();
  const didChangeServers = new vscode.EventEmitter<void>();

  const persistSessions = async (): Promise<void> => {
    const list = Array.from(activeSessions.values()).map((s) => s.connection);
    await context.globalState.update(PERSISTED_SESSIONS_KEY, list);
  };

  // Restore any sessions started in previous VS Code windows.
  const restored = context.globalState.get<KaggleSessionConnection[]>(PERSISTED_SESSIONS_KEY) ?? [];
  for (const conn of restored) {
    const id = `kaggle-${conn.sessionId}`;
    activeSessions.set(id, {
      server: {
        id,
        label: `Kaggle: ${conn.slug} (${conn.machineShape})`,
        connectionInformation: buildConnectionInfo(conn),
      },
      connection: conn,
    });
  }

  const getApiBaseUrl = (): string => {
    const cfg = vscode.workspace.getConfiguration('kaggleRemoteKernel');
    const url = cfg.get<string>('apiBaseUrl');
    if (!url || !url.trim()) {
      throw new Error('Setting kaggleRemoteKernel.apiBaseUrl must not be empty.');
    }
    return url.trim();
  };

  const ensureSecret = async (
    key: string,
    envNames: string[],
    promptTitle: string,
    promptText: string,
    forcePrompt = false
  ): Promise<string | undefined> => {
    if (!forcePrompt) {
      const stored = await context.secrets.get(key);
      if (stored && stored.trim()) {
        return stored.trim();
      }
      for (const envName of envNames) {
        const val = process.env[envName];
        if (val && val.trim()) {
          return val.trim();
        }
      }
    }

    const entered = await vscode.window.showInputBox({
      title: promptTitle,
      prompt: promptText,
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : 'Value cannot be empty.'),
    });

    if (!entered) {
      return undefined;
    }

    const trimmed = entered.trim();
    await context.secrets.store(key, trimmed);
    return trimmed;
  };

  const ensureToken = (forcePrompt = false) =>
    ensureSecret(
      SECRET_TOKEN_KEY,
      ['KAGGLE_API_TOKEN'],
      'Kaggle API Token',
      'Enter your Kaggle API token (e.g. KGAT_...)',
      forcePrompt
    );

  const ensureZrokToken = (forcePrompt = false) =>
    ensureSecret(
      SECRET_ZROK_KEY,
      ['ZROK_TOKEN', 'ZROK_API_TOKEN'],
      'zrok Account Token',
      'Enter your zrok account token (from api-v1.zrok.io)',
      forcePrompt
    );

  const getKernelsWithCache = async (
    client: KaggleClient,
    forceRefresh: boolean
  ): Promise<KaggleKernelSummary[]> => {
    const cached = context.globalState.get<KaggleKernelSummary[]>(CACHE_KERNELS_KEY);
    if (!forceRefresh && cached && cached.length > 0) {
      void client
        .listMyKernels(20)
        .then((fresh) => context.globalState.update(CACHE_KERNELS_KEY, fresh))
        .catch(() => undefined);
      return cached;
    }

    const fresh = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Fetching your Kaggle notebooks...',
        cancellable: false,
      },
      () => client.listMyKernels(20)
    );
    await context.globalState.update(CACHE_KERNELS_KEY, fresh);
    return fresh;
  };

  const createNewNotebookInteractive = async (
    client: KaggleClient,
    knownKernels: KaggleKernelSummary[]
  ): Promise<string | undefined> => {
    const inferredUser = knownKernels[0]?.ref.split('/')[0];

    const title = await vscode.window.showInputBox({
      title: 'Create New Kaggle Notebook',
      prompt: 'Enter a title for the new private Kaggle notebook',
      placeHolder: 'e.g. my-gpu-experiment',
      ignoreFocusOut: true,
      validateInput: (v) => (slugifyTitle(v) ? undefined : 'Title must contain letters or numbers.'),
    });
    if (!title) {
      return undefined;
    }

    let slug = inferredUser ? `${inferredUser}/${slugifyTitle(title)}` : '';
    if (!slug) {
      const fullSlug = await vscode.window.showInputBox({
        title: 'Kaggle Kernel Slug',
        prompt: 'Enter full slug (username/kernel-slug)',
        placeHolder: `username/${slugifyTitle(title)}`,
        ignoreFocusOut: true,
        validateInput: (v) =>
          /^[^/\s]+\/[^/\s]+$/.test(v.trim()) ? undefined : 'Expected format: username/kernel-slug',
      });
      if (!fullSlug) {
        return undefined;
      }
      slug = fullSlug.trim();
    }

    const cfg = vscode.workspace.getConfiguration('kaggleRemoteKernel');
    const enableInternet = cfg.get<boolean>('enableInternet') ?? true;

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Creating Kaggle notebook ${slug}...`,
        cancellable: false,
      },
      () => client.createNotebook({ slug, title: title.trim(), isPrivate: true, enableInternet })
    );

    const updated = [{ ref: slug, title: title.trim(), author: slug.split('/')[0] }, ...knownKernels];
    await context.globalState.update(CACHE_KERNELS_KEY, updated);
    return slug;
  };

  const connectWithRetry = async (
    initialClient: KaggleClient,
    slug: string,
    machineShape: string,
    enableInternet: boolean,
    cancellationToken?: vscode.CancellationToken
  ): Promise<JupyterServer | undefined> => {
    let client = initialClient;
    while (true) {
      const abortController = new AbortController();
      const cancelSub = cancellationToken?.onCancellationRequested(() => abortController.abort());

      try {
        const connection = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Connecting to Kaggle (${slug})...`,
            cancellable: true,
          },
          async (_progress, progressToken) => {
            progressToken.onCancellationRequested(() => abortController.abort());
            return client.startKernelSession({
              slug,
              machineShape,
              enableInternet,
              abortSignal: abortController.signal,
            });
          }
        );

        await context.globalState.update(LAST_SESSION_KEY, {
          slug: connection.slug,
          machineShape,
        } satisfies LastSessionConfig);

        const id = `kaggle-${connection.sessionId}`;
        const server: JupyterServer = {
          id,
          label: `Kaggle: ${connection.slug} (${connection.machineShape})`,
          connectionInformation: buildConnectionInfo(connection),
        };

        activeSessions.set(id, { server, connection });
        await persistSessions();
        didChangeServers.fire();
        return server;
      } catch (err) {
        if (abortController.signal.aborted || cancellationToken?.isCancellationRequested) {
          return undefined;
        }
        const msg = err instanceof Error ? err.message : String(err);

        if (err instanceof KaggleApiError && (err.httpStatus === 409 || err.rpcStatus === 'ALREADY_EXISTS')) {
          const choice = await vscode.window.showErrorMessage(
            `A session for ${slug} is already running on Kaggle. Due to Kaggle API limitations, untracked sessions cannot be attached or stopped remotely — stop it on Kaggle, then retry to start it.`,
            'Open on Kaggle',
            'Retry',
            'Cancel'
          );
          if (choice === 'Open on Kaggle') {
            await vscode.env.openExternal(vscode.Uri.parse(`https://www.kaggle.com/code/${slug}`));
            const afterOpen = await vscode.window.showInformationMessage(
              `Stop the running session for ${slug} on Kaggle, then click Retry to start it here.`,
              'Retry',
              'Cancel'
            );
            if (afterOpen !== 'Retry') {
              return undefined;
            }
          } else if (choice !== 'Retry') {
            return undefined;
          }
        } else if (err instanceof KaggleApiError && (err.httpStatus === 401 || err.rpcStatus === 'UNAUTHENTICATED')) {
          const choice = await vscode.window.showErrorMessage(
            msg,
            'Update Token & Retry',
            'Cancel'
          );
          if (choice !== 'Update Token & Retry') {
            return undefined;
          }
          const updatedToken = await ensureToken(true);
          if (!updatedToken) {
            return undefined;
          }
          client = new KaggleClient(updatedToken, getApiBaseUrl());
        } else {
          const choice = await vscode.window.showErrorMessage(
            `Kaggle Remote Kernel: ${msg}`,
            'Retry',
            'Cancel'
          );
          if (choice !== 'Retry') {
            return undefined;
          }
        }
      } finally {
        cancelSub?.dispose();
      }
    }
  };

  const reconnectOrStartLast = async (
    cancellationToken?: vscode.CancellationToken
  ): Promise<JupyterServer | undefined> => {
    const token = await ensureToken(false);
    if (!token) {
      return undefined;
    }

    let client = new KaggleClient(token, getApiBaseUrl());

    let sessionsChanged = false;
    for (const [id, entry] of activeSessions.entries()) {
      if (await client.isJupyterAlive(entry.connection.jupyterUrl)) {
        didChangeServers.fire();
        return entry.server;
      }
      activeSessions.delete(id);
      sessionsChanged = true;
    }
    if (sessionsChanged) {
      await persistSessions();
      didChangeServers.fire();
    }

    const last = context.globalState.get<LastSessionConfig>(LAST_SESSION_KEY);
    if (!last) {
      return startSessionInteractive(cancellationToken);
    }

    const cfg = vscode.workspace.getConfiguration('kaggleRemoteKernel');
    const enableInternet = cfg.get<boolean>('enableInternet') ?? true;
    return connectWithRetry(client, last.slug, last.machineShape, enableInternet, cancellationToken);
  };

  const startSessionInteractive = async (
    cancellationToken?: vscode.CancellationToken
  ): Promise<JupyterServer | undefined> => {
    const token = await ensureToken(false);
    if (!token) {
      return undefined;
    }

    let client = new KaggleClient(token, getApiBaseUrl());
    let forceRefresh = false;
    let slug = '';

    while (!slug) {
      let kernels: KaggleKernelSummary[];
      try {
        kernels = await getKernelsWithCache(client, forceRefresh);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const choice = await vscode.window.showErrorMessage(
          `Failed to load Kaggle notebooks: ${msg}`,
          'Retry',
          'Cancel'
        );
        if (choice === 'Retry') {
          forceRefresh = true;
          continue;
        }
        return undefined;
      }

      const createItem: vscode.QuickPickItem = {
        label: '$(add) Create new Kaggle notebook...',
        description: 'Create a private notebook on Kaggle and connect',
      };
      const refreshItem: vscode.QuickPickItem = {
        label: '$(refresh) Refresh notebook list',
        description: 'Fetch latest notebooks from Kaggle',
      };
      const customSlugItem: vscode.QuickPickItem = {
        label: '$(edit) Enter custom kernel slug...',
        description: 'Format: username/kernel-slug',
      };

      const kernelItems: vscode.QuickPickItem[] = [
        createItem,
        refreshItem,
        ...kernels.map((k) => ({
          label: k.title || k.ref,
          description: k.ref,
          detail: k.lastRunTime ? `Last run: ${k.lastRunTime}` : undefined,
        })),
        customSlugItem,
      ];

      const pickedKernel = await vscode.window.showQuickPick(kernelItems, {
        title: 'Select Kaggle Notebook',
        placeHolder: 'Choose a Kaggle notebook to start a live remote kernel',
        ignoreFocusOut: true,
      });

      if (!pickedKernel) {
        return undefined;
      }
      if (pickedKernel === refreshItem) {
        forceRefresh = true;
        continue;
      }
      if (pickedKernel === createItem) {
        const created = await createNewNotebookInteractive(client, kernels);
        if (!created) {
          return undefined;
        }
        slug = created;
      } else if (pickedKernel === customSlugItem) {
        const inputSlug = await vscode.window.showInputBox({
          title: 'Kaggle Kernel Slug',
          prompt: 'Enter the Kaggle kernel slug (username/kernel-slug)',
          ignoreFocusOut: true,
          validateInput: (v) =>
            /^[^/\s]+\/[^/\s]+$/.test(v.trim()) ? undefined : 'Expected format: username/kernel-slug',
        });
        if (!inputSlug) {
          return undefined;
        }
        slug = inputSlug.trim();
      } else {
        slug = pickedKernel.description ?? '';
      }
    }

    const cfg = vscode.workspace.getConfiguration('kaggleRemoteKernel');
    const defaultShape = cfg.get<string>('defaultMachineShape') ?? '';
    const enableInternet = cfg.get<boolean>('enableInternet') ?? true;

    const shapes: Array<{ label: string; value: string }> = [
      { label: 'CPU (Default)', value: '' },
      { label: 'GPU - Nvidia Tesla T4', value: 'NvidiaTeslaT4' },
      { label: 'TPU - v3-8', value: 'Tpu1VmV38' },
    ];
    shapes.sort((a, b) => (a.value === defaultShape ? -1 : b.value === defaultShape ? 1 : 0));

    const pickedShape = await vscode.window.showQuickPick(
      shapes.map((s) => ({ label: s.label, description: s.value || 'CPU' })),
      {
        title: 'Select Accelerator',
        placeHolder: 'Choose hardware for this Kaggle session',
        ignoreFocusOut: true,
      }
    );

    if (!pickedShape) {
      return undefined;
    }

    const machineShape = shapes.find((s) => s.label === pickedShape.label)?.value ?? '';
    const requestedShape = machineShape || 'CPU';

    // If we already have a live persisted session for this notebook:
    // attach when the accelerator matches, or stop it first when the user picked a different accelerator.
    for (const [id, entry] of activeSessions.entries()) {
      if (entry.connection.slug === slug) {
        if (await client.isJupyterAlive(entry.connection.jupyterUrl)) {
          const currentShape = entry.connection.machineShape || 'CPU';
          if (currentShape === requestedShape) {
            await context.globalState.update(LAST_SESSION_KEY, {
              slug: entry.connection.slug,
              machineShape,
            } satisfies LastSessionConfig);
            didChangeServers.fire();
            return entry.server;
          }

          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Stopping ${currentShape} session for ${slug} before starting ${requestedShape}...`,
              cancellable: false,
            },
            () => client.cancelKernelSession(entry.connection.sessionId)
          );
        }
        activeSessions.delete(id);
        await persistSessions();
        didChangeServers.fire();
      }
    }

    return connectWithRetry(client, slug, machineShape, enableInternet, cancellationToken);
  };

  const connectSshInteractive = async (): Promise<JupyterServer | undefined> => {
    const kaggleToken = await ensureToken(false);
    if (!kaggleToken) {
      return undefined;
    }
    const zrokToken = await ensureZrokToken(false);
    if (!zrokToken) {
      return undefined;
    }

    const client = new KaggleClient(kaggleToken, getApiBaseUrl());

    let sessionEntry: ActiveSession | undefined;
    for (const entry of activeSessions.values()) {
      if (await client.isJupyterAlive(entry.connection.jupyterUrl)) {
        sessionEntry = entry;
        break;
      }
    }

    if (!sessionEntry) {
      const server = await startSessionInteractive();
      if (!server) {
        return undefined;
      }
      sessionEntry = activeSessions.get(server.id);
    }

    if (!sessionEntry) {
      return undefined;
    }

    const { connection } = sessionEntry;
    const cfg = vscode.workspace.getConfiguration('kaggleRemoteKernel');
    const zrokPath = cfg.get<string>('zrokPath') ?? '';

    try {
      const tunnel = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Setting up Remote-SSH (zrok) for ${connection.slug}...`,
          cancellable: false,
        },
        async (progress) => {
          progress.report({ message: 'Preparing local SSH key & zrok...' });
          const [{ privateKeyPath, publicKey }, zrokBin] = await Promise.all([
            ensureLocalSshKey(),
            ensureLocalZrokBinary(context.globalStorageUri.fsPath, zrokPath),
          ]);
          await ensureLocalZrokEnabled(zrokBin, zrokToken);

          progress.report({ message: 'Starting sshd & zrok tunnel on Kaggle...' });
          const shareToken = await provisionRemoteSshAndZrok(
            connection.jupyterUrl,
            publicKey,
            zrokToken
          );

          progress.report({ message: 'Connecting local zrok tunnel...' });
          const existing = activeTunnels.get(connection.slug);
          if (existing) {
            existing.process.kill();
            activeTunnels.delete(connection.slug);
          }

          const started = await startLocalZrokTunnel({
            zrokBin,
            shareToken,
            slug: connection.slug,
            privateKeyPath,
          });
          activeTunnels.set(connection.slug, started);
          return started;
        }
      );

      const remoteUri = vscode.Uri.parse(
        `vscode-remote://ssh-remote+${tunnel.hostAlias}/kaggle/working`
      );
      await vscode.commands.executeCommand('vscode.openFolder', remoteUri, {
        forceNewWindow: true,
      });
      return sessionEntry.server;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const choice = await vscode.window.showErrorMessage(
        `Kaggle Remote-SSH failed: ${msg}`,
        'Retry',
        'Cancel'
      );
      if (choice === 'Retry') {
        return connectSshInteractive();
      }
      return undefined;
    }
  };

  const collection = jupyterApi.createJupyterServerCollection(
    `${context.extension.id}:kaggleCloud`,
    'Kaggle Cloud',
    {
      onDidChangeServers: didChangeServers.event,
      provideJupyterServers: () => Array.from(activeSessions.values()).map((s) => s.server),
      resolveJupyterServer: async (server) => {
        const entry = activeSessions.get(server.id);
        if (!entry) {
          return server;
        }
        const token = await ensureToken(false);
        if (!token) {
          return server;
        }
        let client = new KaggleClient(token, getApiBaseUrl());
        if (await client.isJupyterAlive(entry.connection.jupyterUrl)) {
          return server;
        }
        const choice = await vscode.window.showWarningMessage(
          `Kaggle session ${entry.connection.slug} is no longer reachable.`,
          'Reconnect',
          'Cancel'
        );
        if (choice !== 'Reconnect') {
          activeSessions.delete(server.id);
          await persistSessions();
          didChangeServers.fire();
          throw new vscode.CancellationError();
        }
        activeSessions.delete(server.id);
        await persistSessions();
        const cfg = vscode.workspace.getConfiguration('kaggleRemoteKernel');
        const enableInternet = cfg.get<boolean>('enableInternet') ?? true;
        const rawShape = entry.connection.machineShape === 'CPU' ? '' : entry.connection.machineShape;
        const replacement = await connectWithRetry(
          client,
          entry.connection.slug,
          rawShape,
          enableInternet
        );
        if (!replacement) {
          throw new vscode.CancellationError();
        }
        return replacement;
      },
    }
  );

  collection.commandProvider = {
    provideCommands: (): JupyterServerCommand[] => {
      const last = context.globalState.get<LastSessionConfig>(LAST_SESSION_KEY);
      const commands: JupyterServerCommand[] = [];
      if (last) {
        commands.push({
          label: `Reconnect: ${last.slug} (${last.machineShape || 'CPU'})`,
          description: 'Reuse active session or start a fresh one in 1 click',
        });
      }
      commands.push({
        label: 'Start Kaggle Cloud Session...',
        description: 'Pick or create a Kaggle notebook and hardware accelerator',
        canBeAutoSelected: activeSessions.size === 0 && !last,
      });
      commands.push({
        label: 'Connect via Remote-SSH (zrok)...',
        description: 'Browse Kaggle files & terminal in VS Code Remote-SSH',
      });
      return commands;
    },
    handleCommand: async (command, token) => {
      let server: JupyterServer | undefined;
      if (command.label.startsWith('Reconnect:')) {
        server = await reconnectOrStartLast(token);
      } else if (command.label.startsWith('Connect via Remote-SSH')) {
        server = await connectSshInteractive();
      } else {
        server = await startSessionInteractive(token);
      }
      if (!server) {
        throw new vscode.CancellationError();
      }
      return server;
    },
  };

  context.subscriptions.push(
    collection,
    didChangeServers,
    {
      dispose: () => {
        for (const t of activeTunnels.values()) {
          t.process.kill();
        }
        activeTunnels.clear();
      },
    },
    vscode.commands.registerCommand('kaggleRemoteKernel.setToken', async () => {
      const token = await ensureToken(true);
      if (token) {
        vscode.window.showInformationMessage('Kaggle API token saved securely in VS Code.');
      }
    }),
    vscode.commands.registerCommand('kaggleRemoteKernel.setZrokToken', async () => {
      const token = await ensureZrokToken(true);
      if (token) {
        vscode.window.showInformationMessage('zrok token saved securely in VS Code.');
      }
    }),
    vscode.commands.registerCommand('kaggleRemoteKernel.createNotebook', async () => {
      const token = await ensureToken(false);
      if (!token) {
        return;
      }
      let client = new KaggleClient(token, getApiBaseUrl());
      const kernels = await getKernelsWithCache(client, false).catch(() => []);
      const slug = await createNewNotebookInteractive(client, kernels);
      if (slug) {
        vscode.window.showInformationMessage(`Created Kaggle notebook: ${slug}`);
      }
    }),
    vscode.commands.registerCommand('kaggleRemoteKernel.startSession', async () => {
      const server = await startSessionInteractive();
      if (server?.connectionInformation) {
        await vscode.env.clipboard.writeText(server.connectionInformation.baseUrl.toString());
        vscode.window.showInformationMessage(
          `${server.label} is ready. Select "Kaggle Cloud" in the notebook Kernel Picker (URL also copied to clipboard).`
        );
      }
    }),
    vscode.commands.registerCommand('kaggleRemoteKernel.reconnectSession', async () => {
      const server = await reconnectOrStartLast();
      if (server) {
        vscode.window.showInformationMessage(`${server.label} is connected.`);
      }
    }),
    vscode.commands.registerCommand('kaggleRemoteKernel.connectSsh', async () => {
      await connectSshInteractive();
    }),
    vscode.commands.registerCommand('kaggleRemoteKernel.stopSsh', async () => {
      if (activeTunnels.size === 0) {
        vscode.window.showInformationMessage('No active zrok SSH tunnels in this window.');
        return;
      }
      for (const t of activeTunnels.values()) {
        t.process.kill();
      }
      activeTunnels.clear();
      vscode.window.showInformationMessage('Stopped all local zrok SSH tunnels.');
    }),
    vscode.commands.registerCommand('kaggleRemoteKernel.stopSession', async () => {
      if (activeSessions.size === 0) {
        vscode.window.showInformationMessage('No active Kaggle sessions started in this window.');
        return;
      }

      const picked = await vscode.window.showQuickPick(
        Array.from(activeSessions.values()).map((s) => ({
          label: s.server.label,
          description: `Session ${s.connection.sessionId}`,
          id: s.server.id,
        })),
        { title: 'Stop Kaggle Session' }
      );
      if (!picked) {
        return;
      }

      const token = await ensureToken(false);
      if (!token) {
        return;
      }

      const entry = activeSessions.get(picked.id);
      if (!entry) {
        return;
      }

      try {
        let client = new KaggleClient(token, getApiBaseUrl());
        await client.cancelKernelSession(entry.connection.sessionId);
        activeSessions.delete(picked.id);
        await persistSessions();
        didChangeServers.fire();
        vscode.window.showInformationMessage(`Stopped ${entry.server.label}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to stop Kaggle session: ${msg}`);
      }
    })
  );
}

export function deactivate(): void {}

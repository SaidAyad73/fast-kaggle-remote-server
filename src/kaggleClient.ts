export interface KaggleKernelSummary {
  ref: string;
  title: string;
  author: string;
  lastRunTime?: string;
}

export interface KaggleSessionConnection {
  sessionId: number;
  slug: string;
  machineShape: string;
  jupyterUrl: string;
  tokenizedJupyterUrl: string;
}

interface KaggleOperationResponse {
  name: string;
  metadata?: {
    kernelSessionId?: number;
  };
  done?: boolean;
  error?: {
    code?: number;
    message?: string;
  } | null;
  response?: {
    jupyterUrl?: string;
    tokenizedJupyterUrl?: string;
  } | null;
}

export class KaggleApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
    public readonly rpcStatus?: string
  ) {
    super(message);
    this.name = 'KaggleApiError';
  }
}

export class KaggleClient {
  constructor(
    private readonly apiToken: string,
    private readonly baseUrl: string
  ) {
    if (!apiToken.trim()) {
      throw new Error('Kaggle API token is required.');
    }
    if (!baseUrl.trim()) {
      throw new Error('Kaggle API base URL is required.');
    }
  }

  private async postRpc<T>(service: string, method: string, body: Record<string, unknown>): Promise<T> {
    const normalizedBase = this.baseUrl.replace(/\/+$/, '');
    const url = `${normalizedBase}/${service}/${method}`;

    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${this.apiToken}`,
            'Content-Type': 'application/json',
            'User-Agent': 'kaggle-remote-kernel-vscode/0.1.0',
          },
          body: JSON.stringify(body),
        });

        const text = await res.text();
        if (!res.ok) {
          throw this.formatApiError(method, res.status, text);
        }

        return text ? (JSON.parse(text) as T) : ({} as T);
      } catch (err) {
        lastErr = err;
        // Retry only on transient transport/connect errors, not HTTP 4xx/5xx API errors.
        if (err instanceof KaggleApiError) {
          throw err;
        }
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
    const causeMsg =
      lastErr instanceof Error
        ? (lastErr as Error & { cause?: { message?: string } }).cause?.message ?? lastErr.message
        : String(lastErr);
    throw new Error(`Could not reach Kaggle API (${causeMsg}). Check your network and retry.`);
  }

  private formatApiError(method: string, httpStatus: number, rawBody: string): KaggleApiError {
    let apiMessage = rawBody.trim();
    let rpcStatus: string | undefined;

    try {
      const parsed = JSON.parse(rawBody) as {
        error?: { message?: string; status?: string };
        message?: string;
      };
      apiMessage = parsed.error?.message ?? parsed.message ?? apiMessage;
      rpcStatus = parsed.error?.status;
    } catch {
      // Keep rawBody if response is not JSON.
    }

    if (httpStatus === 409 || rpcStatus === 'ALREADY_EXISTS') {
      return new KaggleApiError(
        'A session is already running for this notebook on Kaggle. Stop it on Kaggle or pick another notebook.',
        httpStatus,
        rpcStatus
      );
    }
    if (httpStatus === 401 || rpcStatus === 'UNAUTHENTICATED') {
      return new KaggleApiError(
        'Kaggle API token was rejected (401). Update your token via "Kaggle: Set API Token".',
        httpStatus,
        rpcStatus
      );
    }
    if (httpStatus === 403 || rpcStatus === 'PERMISSION_DENIED') {
      return new KaggleApiError(
        `Permission denied (${apiMessage}). Ensure you own this notebook and your token is valid.`,
        httpStatus,
        rpcStatus
      );
    }
    if (httpStatus === 404 || rpcStatus === 'NOT_FOUND') {
      return new KaggleApiError(
        'Kaggle notebook not found. Check the slug or create a new notebook.',
        httpStatus,
        rpcStatus
      );
    }

    return new KaggleApiError(
      `Kaggle ${method} failed (${httpStatus}): ${apiMessage || 'Unknown error'}`,
      httpStatus,
      rpcStatus
    );
  }

  async listMyKernels(pageSize = 30): Promise<KaggleKernelSummary[]> {
    const data = await this.postRpc<{ kernels?: KaggleKernelSummary[] }>(
      'kernels.KernelsApiService',
      'ListKernels',
      { group: 'PROFILE', pageSize }
    );
    return data.kernels ?? [];
  }

  async createNotebook(options: {
    slug: string;
    title: string;
    isPrivate?: boolean;
    enableInternet?: boolean;
  }): Promise<void> {
    const starterNotebook = JSON.stringify({
      cells: [
        {
          cell_type: 'code',
          execution_count: null,
          id: 'init-cell',
          metadata: {},
          outputs: [],
          source: ['print("Kaggle remote session ready")'],
        },
      ],
      metadata: {
        kernelspec: {
          display_name: 'Python 3',
          language: 'python',
          name: 'python3',
        },
      },
      nbformat: 4,
      nbformat_minor: 5,
    });

    await this.postRpc<Record<string, unknown>>(
      'kernels.KernelsApiService',
      'SaveKernel',
      {
        slug: options.slug,
        newTitle: options.title,
        text: starterNotebook,
        language: 'python',
        kernelType: 'notebook',
        isPrivate: options.isPrivate ?? true,
        enableInternet: options.enableInternet ?? true,
      }
    );
  }

  async startKernelSession(options: {
    slug: string;
    machineShape?: string;
    enableInternet?: boolean;
    onPoll?: () => void;
    abortSignal?: AbortSignal;
  }): Promise<KaggleSessionConnection> {
    const reqBody: Record<string, unknown> = {
      slug: options.slug,
      language: 'python',
      kernelType: 'notebook',
      enableInternet: options.enableInternet ?? true,
    };
    if (options.machineShape) {
      reqBody.machineShape = options.machineShape;
    }

    let op = await this.postRpc<KaggleOperationResponse>(
      'kernels.KernelsApiService',
      'CreateKernelSession',
      reqBody
    );

    const sessionId = op.metadata?.kernelSessionId;
    if (!op.name || typeof sessionId !== 'number') {
      throw new Error(`Unexpected CreateKernelSession response: ${JSON.stringify(op)}`);
    }

    const maxAttempts = 120;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (options.abortSignal?.aborted) {
        await this.cancelKernelSession(sessionId).catch(() => undefined);
        throw new Error('Session startup cancelled.');
      }

      if (op.done) {
        if (op.error) {
          throw new Error(`Kaggle session failed: ${op.error.message ?? JSON.stringify(op.error)}`);
        }
        const jupyterUrl = op.response?.jupyterUrl;
        const tokenizedJupyterUrl = op.response?.tokenizedJupyterUrl;
        if (!jupyterUrl || !tokenizedJupyterUrl) {
          throw new Error(`Session completed without Jupyter URLs: ${JSON.stringify(op)}`);
        }
        await this.waitForJupyterReady(jupyterUrl, options.abortSignal);
        return {
          sessionId,
          slug: options.slug,
          machineShape: options.machineShape || 'CPU',
          jupyterUrl,
          tokenizedJupyterUrl,
        };
      }

      options.onPoll?.();
      const delayMs = attempt < 10 ? 500 : 1000;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      op = await this.postRpc<KaggleOperationResponse>(
        'common.OperationsService',
        'GetOperation',
        { name: op.name }
      );
    }

    throw new Error(`Timed out waiting for Kaggle session ${sessionId} to start.`);
  }

  async isJupyterAlive(jupyterUrl: string): Promise<boolean> {
    const statusUrl = `${jupyterUrl.replace(/\/+$/, '')}/api/status`;
    try {
      const res = await fetch(statusUrl, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async waitForJupyterReady(jupyterUrl: string, abortSignal?: AbortSignal): Promise<void> {
    const statusUrl = `${jupyterUrl.replace(/\/+$/, '')}/api/status`;
    for (let attempt = 0; attempt < 40; attempt++) {
      if (abortSignal?.aborted) {
        throw new Error('Session startup cancelled.');
      }
      try {
        const res = await fetch(statusUrl, { signal: abortSignal });
        if (res.ok) {
          return;
        }
      } catch {
        // Retry until the Jupyter proxy finishes booting.
      }
      const delayMs = attempt < 10 ? 300 : 750;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    throw new Error('Kaggle Jupyter server did not become reachable in time.');
  }

  async cancelKernelSession(sessionId: number): Promise<void> {
    await this.postRpc<Record<string, unknown>>(
      'kernels.KernelsApiService',
      'CancelKernelSession',
      { kernelSessionId: sessionId }
    );
  }
}

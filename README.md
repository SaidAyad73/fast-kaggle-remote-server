# Kaggle Remote Kernel

Run local VS Code notebooks on Kaggle cloud kernels and open Kaggle workspaces over VS Code Remote-SSH.

## Requirements

- A Kaggle API token (`KGAT_...`)
- A [zrok](https://zrok.io/) account token (only required for Remote-SSH)

## Setup

1. Run `Kaggle: Set API Token` from the Command Palette, or set `KAGGLE_API_TOKEN` in your environment.
2. If you plan to use Remote-SSH, run `Kaggle: Set zrok Token`, or set `ZROK_TOKEN` / `ZROK_API_TOKEN`.

## Usage

### Run a notebook on Kaggle

1. Open a `.ipynb` file in VS Code.
2. Click **Select Kernel** > **Kaggle Cloud** > **Start Kaggle Cloud Session...**
3. Pick an existing Kaggle notebook (or create a new private one) and choose an accelerator: `CPU`, `NvidiaTeslaT4`, or `Tpu1VmV38`.
4. Run cells in VS Code. If a session for that notebook is already open with the same accelerator, it reattaches; if you pick a different accelerator, it stops the old session and starts a new one.

Use **Reconnect** in the **Kaggle Cloud** menu (or `Kaggle: Reconnect Remote Kernel`) to resume your last session. Run `Kaggle: Stop Remote Kernel Session` when you are done.

### Open a Kaggle workspace via Remote-SSH

1. Select **Connect via Remote-SSH (zrok)...** under **Kaggle Cloud**, or run `Kaggle: Connect via Remote-SSH (zrok)`.
2. The extension opens `/kaggle/working` in a new VS Code window over SSH.
3. Run `Kaggle: Disconnect Remote-SSH (zrok)` to close local tunnels.

## Settings

- `kaggleRemoteKernel.defaultMachineShape`: Default accelerator (`""` for CPU, `NvidiaTeslaT4`, or `Tpu1VmV38`).
- `kaggleRemoteKernel.enableInternet`: Enable internet access for new sessions (default `true`).
- `kaggleRemoteKernel.zrokPath`: Optional path to a local `zrok` executable. Leave empty to download it automatically.

# Kaggle Remote Kernel (VS Code Extension)

Connect local `.ipynb` notebooks in VS Code directly to live Kaggle cloud Jupyter kernels (CPU, GPU T4, TPU v3-8) without opening the Kaggle web UI or copying session tokens.

## Features

- Registers a **Kaggle Cloud** server provider inside VS Code's native Notebook Kernel Picker (`ms-toolsai.jupyter`).
- Automatically provisions a Kaggle interactive session via Kaggle's RPC API, polls until ready, and passes the live Jupyter URL and JWT token directly to VS Code.
- Stores your `KGAT_...` token securely in VS Code `SecretStorage` (or reads `KAGGLE_API_TOKEN` from your environment).
- Includes Command Palette commands:
  - `Kaggle: Set API Token`
  - `Kaggle: Start Remote Kernel Session`
  - `Kaggle: Stop Remote Kernel Session`

## Usage

1. Open any `.ipynb` notebook in VS Code.
2. Click **Select Kernel** -> **Kaggle Cloud** -> **Start Kaggle Cloud Session...**
3. Enter your Kaggle API token (`KGAT_...`) on first use (saved securely in VS Code Secrets).
4. Pick a Kaggle notebook and accelerator (`CPU`, `NvidiaTeslaT4`, or `Tpu1VmV38`).
5. VS Code connects directly to the live cloud kernel—run cells individually with full inline output.
6. When finished, run `Kaggle: Stop Remote Kernel Session` from the Command Palette to shut down the cloud session.

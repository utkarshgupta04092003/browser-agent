# Browser Agent

Browser Agent is a Windows desktop app and Chromium side panel extension. Use the floating bar to start a browser task from anywhere, or use the extension to work with the tab you already have open.

[Watch the desktop and extension demos →](DEMOS.md)

## Use the portable Windows app

Download `BrowserAgent.exe` from [GitHub Releases](https://github.com/utkarshgupta04092003/browser-agent/releases) and double-click it. The executable includes Python and the app's Python dependencies. You'll need Microsoft Edge WebView2 for the app window and an installed Chromium browser for browser tasks.

Complete first-run setup, then press **Ctrl + Shift + Space** to show the floating bar. When the bar is hidden, you can also open Browser Agent from the Windows system tray.

## Download and run from source

Install Python 3.13 and have Chrome, Brave, or another supported Chromium browser available. From the [GitHub repository](https://github.com/utkarshgupta04092003/browser-agent), choose **Code → Download ZIP** and extract it, or clone it:

```powershell
git clone https://github.com/utkarshgupta04092003/browser-agent.git
cd browser-agent
```

Open PowerShell in the extracted or cloned folder and run:

```powershell
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt -r desktop\requirements.txt
.\.venv\Scripts\python.exe desktop\main.py
```

Choose an AI provider and model during setup, enter an API key if required, and test the connection. For the desktop agent, pick a browser and start with **Fresh session**. Press **Ctrl + Shift + Space** to open the floating bar. Try `Open https://example.com and tell me the page title.`

## Load the extension

1. Keep the desktop app running. The extension uses its local engine.
2. Open `chrome://extensions` in Chrome or `brave://extensions` in Brave.
3. Enable **Developer mode**, click **Load unpacked**, and select the repository's `extension` folder.
4. Open a webpage, then click the **Browser Agent** toolbar icon. Try `Summarize this page in three points.`

When updating the source, restart the desktop app and click **Reload** on the installed extension.

## Build the Windows EXE

This section is for maintainers. If you already have `BrowserAgent.exe`, follow [Use the portable Windows app](#use-the-portable-windows-app).

After installing the dependencies above, run this from the repository root on Windows:

```powershell
.\.venv\Scripts\python.exe -m PyInstaller --noconfirm desktop\build.spec
```

The output is `dist\BrowserAgent.exe`. The build specification bundles the Python runtime, local engine, UI assets, and browser workers. API keys and personal settings are stored separately on each user's machine.

## How it works

### Desktop agent

```mermaid
flowchart LR
    Bar["Floating bar · pywebview"] <-->|"HTTP + streamed progress"| API["Local FastAPI engine"]
    API <-->|"Plan + recent turns"| AI["Configured AI provider"]
    API -->|"Browser task"| Agent["Browser Use runner"]
    Agent <-->|"Tool actions and page observations · CDP"| Browser["Chromium task window"]
```

The planner decides whether the prompt needs a browser. Conversational replies can return without opening one. Browser tasks use Browser Use to drive the selected Chromium browser. Desktop conversation context is held in memory until the app exits.

### Browser extension

```mermaid
flowchart LR
    Panel["Chromium side panel"] <-->|"HTTP + SSE browser-action events"| API["Local FastAPI engine"]
    API <-->|"Plan, tool results, next action"| AI["Configured AI provider"]
    API --- History[("SQLite chat history")]
    Panel <-->|"chrome.debugger · CDP"| Tab["Current tab · isolated DOM context"]
```

The side panel executes browser actions in the tab selected when the task starts and posts observations back to the engine. An optional reference tab is read-only. Where required, the engine asks for approval before issuing an action. Saved extension conversations use local SQLite. Page observations and prompts are sent to the configured provider when needed.

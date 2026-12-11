const {
  app,
  BrowserWindow,
  shell,
  ipcMain,
  session,
  safeStorage,
} = require("electron");
const path = require("path");
const fs = require("fs");

process.env.USER_DATA_PATH = app.getPath("userData");
const AUTH_FILE = path.join(app.getPath("userData"), "auth.dat");

app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");

let mainWindow;
let loginWindow = null;

function saveEncryptedToken(token) {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(token);
      fs.writeFileSync(AUTH_FILE, encrypted);
    } else {
      fs.writeFileSync(AUTH_FILE, Buffer.from(token, "utf8"));
    }
  } catch (e) {
    console.error("Fout bij opslaan token:", e);
  }
}

function loadEncryptedToken() {
  try {
    if (!fs.existsSync(AUTH_FILE)) return null;
    const data = fs.readFileSync(AUTH_FILE);
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(data);
    }
    return data.toString("utf8");
  } catch (e) {
    return null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: "Discord Quest Automation",
    backgroundColor: "#0b0c10",
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  setTimeout(() => {
    mainWindow.loadURL("http://localhost:3000");
  }, 600);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === "https://discord.com/quest-home") {
      const discordAppDir = path.join(
        process.env.LOCALAPPDATA || "",
        "Discord",
      );
      if (fs.existsSync(discordAppDir)) {
        shell.openExternal("discord://discord.com/quest-home");
      } else {
        shell.openExternal(url);
      }
      return { action: "deny" };
    }
    shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

ipcMain.handle("get-saved-token", () => {
  return loadEncryptedToken();
});

ipcMain.handle("discord-logout", async () => {
  if (fs.existsSync(AUTH_FILE)) {
    fs.unlinkSync(AUTH_FILE);
  }
  const loginSession = session.fromPartition("persist:discord_login");
  await loginSession.clearStorageData();
  return true;
});

ipcMain.handle("discord-login", () => {
  if (loginWindow) {
    loginWindow.focus();
    return;
  }

  const loginSession = session.fromPartition("persist:discord_login");
  let tokenCaptured = false;

  loginWindow = new BrowserWindow({
    width: 520,
    height: 740,
    title: "Inloggen bij Discord",
    backgroundColor: "#313338",
    autoHideMenuBar: true,
    parent: mainWindow,
    modal: true,
    webPreferences: {
      session: loginSession,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const filter = { urls: ["https://discord.com/api/*"] };
  loginSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const authHeader =
      details.requestHeaders["Authorization"] ||
      details.requestHeaders["authorization"];
    if (authHeader && !tokenCaptured && !authHeader.startsWith("Bearer")) {
      tokenCaptured = true;
      saveEncryptedToken(authHeader);

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("token-received", authHeader);
      }
      if (loginWindow && !loginWindow.isDestroyed()) {
        loginWindow.close();
      }
    }
    callback({ requestHeaders: details.requestHeaders });
  });

  loginWindow.loadURL("https://discord.com/login");

  loginWindow.on("closed", () => {
    loginWindow = null;
  });
});

app.whenReady().then(() => {
  require("./server.js");
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

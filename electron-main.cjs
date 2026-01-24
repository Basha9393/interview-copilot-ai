const { app, BrowserWindow, systemPreferences, ipcMain, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const isDev = !app.isPackaged;

const DOCK_PREF_PATH = path.join(app.getPath('userData'), 'dock-pref.json');

function getDockPref() {
  try {
    const raw = fs.readFileSync(DOCK_PREF_PATH, 'utf8');
    const data = JSON.parse(raw);
    return { dockHidden: !!data.dockHidden };
  } catch {
    return { dockHidden: false };
  }
}

function setDockPref({ dockHidden }) {
  try {
    fs.mkdirSync(path.dirname(DOCK_PREF_PATH), { recursive: true });
    fs.writeFileSync(DOCK_PREF_PATH, JSON.stringify({ dockHidden }), 'utf8');
  } catch (e) {
    console.error('Failed to save dock preference:', e);
  }
}

let mainWindow;
let clickThroughEnabled = false;

// Enable Chrome flags for better audio/video support
app.commandLine.appendSwitch('enable-features', 'WebRtcAllowInputVolumeAdjustment');
app.commandLine.appendSwitch('enable-usermedia-screen-capturing');
app.commandLine.appendSwitch('auto-select-desktop-capture-source', 'Entire screen');

// Request microphone permissions on macOS
if (process.platform === 'darwin') {
  systemPreferences.askForMediaAccess('microphone').catch(() => {
    console.log('Microphone permission will be requested when needed');
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 500,
    minHeight: 650,
    transparent: true, // Required for opacity to work correctly
    hasShadow: false, // Prevents shadow artifacts with transparency
    frame: true,
    titleBarStyle: 'hiddenInset',
    fullscreenable: false, // Prevents the app from going full-screen
    alwaysOnTop: false, // Start normal, can be toggled
    webPreferences: {
      nodeIntegration: true, // Enable for IPC
      contextIsolation: false, // Allow IPC communication
      webSecurity: false, // Allow for display capture and API calls
      enableRemoteModule: false,
      enableWebSQL: false,
      allowRunningInsecureContent: false,
      // Allow external API calls
      webviewTag: true,
    },
  });

  // In development, load from Vite dev server
  // In production, load from built files
  if (isDev) {
    // Read port from environment variable or default to 3000
    const devPort = process.env.VITE_PORT || '3000';
    mainWindow.loadURL(`http://localhost:${devPort}`);
    console.log(`✅ Connecting to Vite dev server on port ${devPort}`);
    // DevTools removed for cleaner UI
  } else {
    // In packaged app, resources are in app.getAppPath()
    const indexPath = path.join(app.getAppPath(), 'dist', 'index.html');
    mainWindow.loadFile(indexPath);
  }
  
  // Add error handling for loading
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    console.error('Failed to load:', errorCode, errorDescription);
  });

  // Handle ALL permission requests - grant everything for local app
  mainWindow.webContents.session.setPermissionRequestHandler((webContents, permission, callback) => {
    // Grant all permissions for local file:// protocol
      callback(true);
  });

  // Handle permission check requests
  mainWindow.webContents.session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    // Allow all permissions
      return true;
  });

  // Prevent the app from navigating away
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('http://localhost') && !url.startsWith('file://')) {
      event.preventDefault();
    }
  });
  
  // Cleanup when window is closed
  mainWindow.on('closed', () => {
    console.log('🪟 Main window closed, cleaning up...');
    mainWindow = null;
  });
}

// IPC handlers for transparency controls
ipcMain.on('set-opacity', (event, opacity) => {
  if (mainWindow) {
    mainWindow.setOpacity(opacity);
  }
});

ipcMain.on('set-always-on-top', (event, enabled) => {
  if (mainWindow) {
    if (enabled) {
      mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      mainWindow.setAlwaysOnTop(true, 'floating');
      console.log('📌 Always On Top: ENABLED (Visible on Full Screen)');
    } else {
      mainWindow.setAlwaysOnTop(false);
      mainWindow.setVisibleOnAllWorkspaces(false);
      console.log('📌 Always On Top: DISABLED');
      // Re-apply dock hide so pin/unpin doesn’t bring icon back when "hide dock" is on
      if (process.platform === 'darwin') {
        if (getDockPref().dockHidden) app.dock.hide();
        else app.dock.show();
      }
    }
  }
});

ipcMain.on('set-click-through', (event, enabled) => {
  if (mainWindow) {
    clickThroughEnabled = enabled;
    mainWindow.setIgnoreMouseEvents(enabled, { forward: true });
    console.log('Click-through set via IPC:', enabled);
  }
});

// Mini mode handler - resize window
ipcMain.on('set-mini-mode', (event, enabled) => {
  console.log('Mini mode toggle received:', enabled);
  if (mainWindow) {
    // Exit fullscreen/maximize if active
    if (mainWindow.isFullScreen()) {
      console.log('Exiting fullscreen mode');
      mainWindow.setFullScreen(false);
    }
    if (mainWindow.isMaximized()) {
      console.log('Unmaximizing window');
      mainWindow.unmaximize();
    }
    
    if (enabled) {
      // Switch to compact mode - 600x750px
      console.log('Resizing to mini mode: 600x750');
      // Set constraints and resize
      mainWindow.setMinimumSize(500, 650);
      mainWindow.setMaximumSize(800, 1000);
      // Use setTimeout to ensure fullscreen/maximize exit completes first
      setTimeout(() => {
        mainWindow.setSize(600, 750, true);
        const [width, height] = mainWindow.getSize();
        console.log('Window size after resize:', width, 'x', height);
      }, 100);
    } else {
      // Restore to normal wide mode
      console.log('Resizing to normal mode: 1400x900');
      // CRITICAL: Remove max size constraint BEFORE setting min size
      mainWindow.setMaximumSize(10000, 10000); // Very large number = no practical limit
      mainWindow.setMinimumSize(1000, 700);
      // Use setTimeout to ensure fullscreen/maximize exit completes first
      setTimeout(() => {
        mainWindow.setSize(1400, 900, true);
        const [width, height] = mainWindow.getSize();
        console.log('Window size after resize:', width, 'x', height);
      }, 100);
    }
  }
});

// Dock visibility (macOS) - permanently hide/show icon; independent of pin state
ipcMain.handle('get-dock-supported', () => process.platform === 'darwin');

ipcMain.handle('get-dock-preference', () => {
  const { dockHidden } = getDockPref();
  return { dockHidden, dockVisible: !dockHidden };
});

ipcMain.on('set-dock-visible', (event, visible) => {
  if (process.platform !== 'darwin') return;
  const dockHidden = !visible;
  setDockPref({ dockHidden });
  if (dockHidden) {
    app.dock.hide();
    console.log('🚢 Dock: HIDDEN (icon removed from dock)');
  } else {
    app.dock.show();
    console.log('🚢 Dock: VISIBLE (icon shown in dock)');
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dock-visibility-changed', visible);
  }
});

// Screen Invisibility handler - hide from screen capture/sharing
// Uses setContentProtection to block window from appearing in screen sharing
ipcMain.on('set-screen-invisible', (event, enabled) => {
  if (mainWindow) {
    mainWindow.setContentProtection(enabled);
    console.log(`🔒 Screen invisibility ${enabled ? 'ENABLED' : 'DISABLED'} - Window ${enabled ? 'hidden from' : 'visible in'} Zoom/Teams/Meet`);
    
    if (enabled) {
      console.log('✓ This app is now hidden from screen sharing software');
      console.log('✓ The window remains visible on your physical display');
    }
    
    // Send confirmation back to renderer
    mainWindow.webContents.send('screen-invisible-status', enabled);
  }
});

// App lifecycle
app.whenReady().then(() => {
  createWindow();

  // Apply dock preference (macOS) at launch: show or hide icon
  if (process.platform === 'darwin') {
    const { dockHidden } = getDockPref();
    if (dockHidden) {
      app.dock.hide();
      console.log('🚢 Dock: HIDDEN on launch (saved preference)');
    } else {
      app.dock.show();
      console.log('🚢 Dock: VISIBLE on launch (default / saved preference)');
    }
  }

  // Register global shortcut for click-through toggle (Shift+C)
  const ret = globalShortcut.register('Shift+C', () => {
    if (mainWindow) {
      clickThroughEnabled = !clickThroughEnabled;
      mainWindow.setIgnoreMouseEvents(clickThroughEnabled, { forward: true });
      console.log('Click-through toggled via Shift+C:', clickThroughEnabled);
      
      // Notify renderer process about the change
      mainWindow.webContents.send('click-through-toggled', clickThroughEnabled);
    }
  });

  if (!ret) {
    console.log('Shift+C shortcut registration failed');
  }

  console.log('Shift+C shortcut registered:', globalShortcut.isRegistered('Shift+C'));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // Unregister all shortcuts
  globalShortcut.unregisterAll();
  
  // Kill any child processes (like Vite dev server) to free up port 3000
  if (isDev) {
    console.log('🧹 Cleaning up dev server...');
    // This ensures the Vite server is terminated when Electron closes
    process.exit(0);
  }
  
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  // Unregister all shortcuts when app is about to quit
  globalShortcut.unregisterAll();
  
  // Force cleanup of any remaining processes
  if (isDev) {
    console.log('🧹 Force cleanup on quit...');
  }
});

// Handle any uncaught errors
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
});

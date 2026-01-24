const { app, BrowserWindow, systemPreferences, ipcMain, globalShortcut } = require('electron');
const path = require('path');
const isDev = !app.isPackaged;

let mainWindow;
let clickThroughEnabled = false;
let currentOpacity = 1.0; // Track current opacity value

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
    backgroundColor: '#0d0d0d',
    transparent: false, // Start opaque, can be toggled
    frame: true,
    titleBarStyle: 'hiddenInset',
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
  
  // Handle fullscreen changes to restore native opacity
  mainWindow.on('enter-full-screen', () => {
    console.log('🖥️ Entered fullscreen mode - opacity will use CSS');
    // Apply current opacity via CSS (native setOpacity doesn't work in fullscreen)
    mainWindow.webContents.executeJavaScript(`
      document.body.style.opacity = ${currentOpacity};
      document.body.style.transition = 'opacity 0.2s ease';
    `).catch(err => console.error('Failed to set CSS opacity on fullscreen enter:', err));
    console.log(`🎨 CSS opacity applied on fullscreen enter: ${currentOpacity}`);
  });

  mainWindow.on('leave-full-screen', () => {
    console.log('🖥️ Exited fullscreen mode - restoring native opacity');
    // Restore native opacity using stored value
    if (mainWindow) {
      mainWindow.setOpacity(currentOpacity);
      // Clear CSS opacity
      mainWindow.webContents.executeJavaScript(`
        document.body.style.opacity = '';
      `).catch(() => {});
      console.log(`🎨 Native opacity restored: ${currentOpacity}`);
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
    currentOpacity = opacity; // Store current opacity value
    // Check if window is in fullscreen mode
    if (mainWindow.isFullScreen()) {
      // In fullscreen mode, setOpacity() doesn't work reliably on macOS
      // Use CSS opacity via webContents instead
      mainWindow.webContents.executeJavaScript(`
        document.body.style.opacity = ${opacity};
        document.body.style.transition = 'opacity 0.2s ease';
      `).catch(err => console.error('Failed to set CSS opacity:', err));
      console.log(`🎨 Opacity set via CSS (fullscreen mode): ${opacity}`);
    } else {
      // Normal mode: use native setOpacity
      mainWindow.setOpacity(opacity);
      console.log(`🎨 Opacity set via native API: ${opacity}`);
    }
  }
});

ipcMain.on('set-always-on-top', (event, enabled) => {
  if (mainWindow) {
    if (enabled) {
      // Use 'screen-saver' level on macOS to stay above fullscreen apps
      // This is the highest level that works above fullscreen applications
      if (process.platform === 'darwin') {
        mainWindow.setAlwaysOnTop(true, 'screen-saver', 1);
      } else {
        mainWindow.setAlwaysOnTop(true, 'floating');
      }
      console.log('📌 Always On Top: ENABLED (screen-saver level)');
    } else {
      mainWindow.setAlwaysOnTop(false);
      console.log('📌 Always On Top: DISABLED');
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

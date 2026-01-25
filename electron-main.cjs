const { app, BrowserWindow, systemPreferences, ipcMain, globalShortcut, desktopCapturer, screen, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const isDev = !app.isPackaged;

// Try to load node-screenshots as alternative screenshot method
let nodeScreenshots = null;
try {
  nodeScreenshots = require('node-screenshots');
  console.log('✅ node-screenshots loaded successfully');
} catch (err) {
  console.log('ℹ️ node-screenshots not available, will use desktopCapturer:', err.message);
}

const DOCK_PREF_PATH = path.join(app.getPath('userData'), 'dock-pref.json');

// Dock preference: Always default to visible (icon in dock) - never persist
// This ensures dock icon is always visible on every app launch
function getDockPref() {
  // Always return default: dock visible (not hidden)
  return { dockHidden: false };
}

function setDockPref({ dockHidden }) {
  // Don't save dock preference - always use default on next launch
  // This function is kept for compatibility but doesn't persist
}

let mainWindow;
let testWindow = null; // Screen share test floating window
let screenCaptureWindow = null; // Screen capture overlay window
let clickThroughEnabled = false;
let clickThroughBeforeNano = false;
let nanoBounds = null; // { x, y, width, height } before nano
let isNanoMode = false;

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
    backgroundColor: '#0a0a0a', // Dark background - ensures content is visible even if transparent
    transparent: true, // Required for opacity to work correctly
    hasShadow: false, // Prevents shadow artifacts with transparency
    frame: true,
    titleBarStyle: 'hiddenInset',
    fullscreenable: false, // Prevents the app from going full-screen
    alwaysOnTop: false, // Start normal, can be toggled
    minimizable: false, // Use custom nano-minimize button instead (100x100, click to restore)
    show: false, // Don't show until ready-to-show event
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

  // Set initial opacity to 1.0 (fully visible) - important for transparent windows
  mainWindow.setOpacity(1.0);
  console.log('✅ Initial opacity set to 1.0');

  // Add error handling for loading BEFORE loading
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    console.error('❌ Failed to load:', errorCode, errorDescription, 'URL:', validatedURL);
    if (isMainFrame) {
      console.error('Main frame failed to load. The Vite dev server might not be running.');
      // DevTools disabled
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    console.log('✅ Page finished loading successfully');
  });

  mainWindow.webContents.on('dom-ready', () => {
    console.log('✅ DOM ready - content should be visible');
  });

  // In development, load from Vite dev server
  // In production, load from built files
  if (isDev) {
    // Read port from environment variable or default to 3000
    const devPort = process.env.VITE_PORT || '3000';
    const devURL = `http://localhost:${devPort}`;
    console.log(`🔄 Attempting to load from Vite dev server: ${devURL}`);
    mainWindow.loadURL(devURL).catch(err => {
      console.error('❌ Error loading URL:', err);
    });
  } else {
    // In packaged app, resources are in app.getAppPath()
    const indexPath = path.join(app.getAppPath(), 'dist', 'index.html');
    console.log(`🔄 Loading from file: ${indexPath}`);
    mainWindow.loadFile(indexPath).catch(err => {
      console.error('❌ Error loading file:', err);
    });
  }

  // Show window when ready
  mainWindow.once('ready-to-show', () => {
    if (!mainWindow.isVisible()) {
      mainWindow.show();
    }
    if (!mainWindow.isFocused()) {
      mainWindow.focus();
    }
    // Ensure opacity is still 1.0
    mainWindow.setOpacity(1.0);
    console.log('✅ Window shown and focused');
    
    // DevTools disabled - keep console hidden
  });

  // Fallback: Show window after a short delay if ready-to-show doesn't fire
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) {
        mainWindow.show();
        mainWindow.center(); // Center on screen
        mainWindow.focus();
        mainWindow.setOpacity(1.0); // Ensure opacity is 1.0
        console.log('✅ Window shown (fallback) and centered');
      }
    }
  }, 1000);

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

  // getDisplayMedia (e.g. Test tab screen-share) — Electron requires a handler; use desktopCapturer
  mainWindow.webContents.session.setDisplayMediaRequestHandler(
    (request, callback) => {
      desktopCapturer.getSources({ types: ['screen', 'window'] })
        .then((sources) => {
          const src = sources[0];
          if (src) {
            callback({ video: src });
          } else {
            callback({});
          }
        })
        .catch((err) => {
          console.error('Desktop capturer error:', err);
          callback({});
        });
    },
    process.platform === 'darwin' ? { useSystemPicker: true } : undefined
  );

  // Prevent the app from navigating away
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('http://localhost') && !url.startsWith('file://')) {
      event.preventDefault();
    }
  });
  
  mainWindow.on('closed', () => {
    console.log('🪟 Main window closed, cleaning up...');
    mainWindow = null;
    nanoBounds = null;
    isNanoMode = false;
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
        app.dock.show();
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

// Nano-minimize: shrink to 100x100; click window to restore
ipcMain.on('nano-minimize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isNanoMode) return;
  if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  const b = mainWindow.getBounds();
  nanoBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
  mainWindow.setMinimumSize(100, 100);
  mainWindow.setMaximumSize(100, 100);
  mainWindow.setSize(100, 100, true);
  isNanoMode = true;
  clickThroughBeforeNano = clickThroughEnabled;
  mainWindow.setIgnoreMouseEvents(false);
  if (clickThroughEnabled) {
    clickThroughEnabled = false;
    mainWindow.webContents.send('click-through-toggled', false);
  }
  mainWindow.webContents.send('nano-mode-changed', true);
  console.log('📐 Nano mode: 100x100 (click window to restore)');
  
  // Inject click handler script to catch all clicks when in nano mode
  mainWindow.webContents.executeJavaScript(`
    (function() {
      if (window.__nanoClickHandler) return;
      window.__nanoClickHandler = function(e) {
        console.log('🖱️ Nano window clicked', e.type);
        if (window.require && window.require('electron')) {
          window.require('electron').ipcRenderer.send('nano-restore');
        }
      };
      document.addEventListener('mousedown', window.__nanoClickHandler, true);
      document.addEventListener('click', window.__nanoClickHandler, true);
      document.addEventListener('pointerdown', window.__nanoClickHandler, true);
      console.log('✅ Nano click handlers injected');
    })();
  `).catch(err => console.error('Failed to inject nano click handler:', err));
});

ipcMain.on('nano-restore', () => {
  console.log('📐 nano-restore IPC received', { isNanoMode, hasBounds: !!nanoBounds, windowExists: !!mainWindow });
  if (!mainWindow || mainWindow.isDestroyed()) {
    console.log('❌ Window not available');
    return;
  }
  if (!isNanoMode) {
    console.log('❌ Not in nano mode');
    return;
  }
  if (!nanoBounds) {
    console.log('❌ No saved bounds');
    return;
  }
  console.log('✅ Restoring from nano mode...');
  mainWindow.setMinimumSize(500, 650);
  mainWindow.setMaximumSize(10000, 10000);
  mainWindow.setSize(nanoBounds.width, nanoBounds.height, true);
  mainWindow.setPosition(nanoBounds.x, nanoBounds.y);
  isNanoMode = false;
  nanoBounds = null;
  clickThroughEnabled = clickThroughBeforeNano;
  mainWindow.setIgnoreMouseEvents(clickThroughEnabled, { forward: true });
  if (clickThroughEnabled) mainWindow.webContents.send('click-through-toggled', true);
  mainWindow.webContents.send('nano-mode-changed', false);
  console.log('📐 Nano restore: previous size restored');
  
  // Remove injected click handlers
  mainWindow.webContents.executeJavaScript(`
    (function() {
      if (window.__nanoClickHandler) {
        document.removeEventListener('mousedown', window.__nanoClickHandler, true);
        document.removeEventListener('click', window.__nanoClickHandler, true);
        document.removeEventListener('pointerdown', window.__nanoClickHandler, true);
        window.__nanoClickHandler = null;
        console.log('✅ Nano click handlers removed');
      }
    })();
  `).catch(err => console.error('Failed to remove nano click handler:', err));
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
  // Toggle dock visibility during session (but always reset to visible on next launch)
  // Don't persist preference - always default to visible
  if (!visible) {
    app.dock.hide();
    console.log('🚢 Dock: HIDDEN (icon removed from dock - will reset to visible on next launch)');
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

// Screen Share Test floating window
ipcMain.on('open-screen-share-test-window', () => {
  if (testWindow && !testWindow.isDestroyed()) {
    testWindow.focus();
    return;
  }

  const testHtmlPath = path.join(__dirname, 'screen-share-test.html');
  
  testWindow = new BrowserWindow({
    width: 640,
    height: 480,
    minWidth: 480,
    minHeight: 360,
    transparent: false,
    hasShadow: true,
    frame: false, // Frameless for custom drag
    alwaysOnTop: true, // Keep on top for testing
    resizable: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
    },
  });

  // Permanently hide from screen capture: preview must never appear in shared content (no recursion)
  testWindow.setContentProtection(true);
  console.log('🔒 Screen Share Preview: permanently excluded from screen capture');

  // Set display media request handler for screen capture (like main window)
  // This allows the test window to properly capture desktop/screen content
  // With useSystemPicker: true on macOS, the system will show a dialog
  // where the user can select "Entire Screen" to see desktop, icons, dock
  testWindow.webContents.session.setDisplayMediaRequestHandler(
    (request, callback) => {
      desktopCapturer.getSources({ types: ['screen', 'window'] })
        .then((sources) => {
          // With useSystemPicker, the system dialog handles selection
          // But we still need to provide a source - prefer screen sources
          const screenSource = sources.find(s => 
            s.id.startsWith('screen:') || 
            s.name.toLowerCase().includes('screen') ||
            s.name.toLowerCase().includes('entire')
          ) || sources[0];
          
          if (screenSource) {
            console.log('Test window: Using source:', screenSource.name);
            callback({ video: screenSource });
          } else if (sources.length > 0) {
            // Fallback to first available source
            callback({ video: sources[0] });
          } else {
            console.warn('Test window: No sources available');
            callback({});
          }
        })
        .catch((err) => {
          console.error('Desktop capturer error in test window:', err);
          callback({});
        });
    },
    // On macOS, use system picker so user can choose "Entire Screen"
    process.platform === 'darwin' ? { useSystemPicker: true } : undefined
  );

  // Make the entire window draggable
  testWindow.webContents.executeJavaScript(`
    document.body.style.webkitAppRegion = 'drag';
    document.querySelectorAll('button, input, video').forEach(el => {
      el.style.webkitAppRegion = 'no-drag';
    });
  `).catch(() => {});

  // Load the HTML file
  if (isDev) {
    // In dev, load from file system
    testWindow.loadFile(testHtmlPath);
  } else {
    // In production, load from app path
    const prodPath = path.join(app.getAppPath(), 'screen-share-test.html');
    testWindow.loadFile(prodPath);
  }

  testWindow.on('closed', () => {
    testWindow = null;
  });

  console.log('🪟 Screen Share Test window opened');
});

ipcMain.on('close-screen-share-test-window', () => {
  if (testWindow && !testWindow.isDestroyed()) {
    testWindow.close();
    testWindow = null;
  }
});

// Screen Capture with Region Selection
ipcMain.on('start-screen-capture', () => {
  if (screenCaptureWindow && !screenCaptureWindow.isDestroyed()) {
    screenCaptureWindow.focus();
    return;
  }

  console.log('📸 Starting screen capture...');

  // Get all displays
  const { screen } = require('electron');
  const displays = screen.getAllDisplays();
  
  // Find the primary display or use the first one
  const primaryDisplay = screen.getPrimaryDisplay();
  const bounds = primaryDisplay.bounds;
  
  console.log('📸 Primary display bounds:', bounds);

  // Create window for window picker and screenshot cropping
  screenCaptureWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    frame: true,
    backgroundColor: '#0a0a0a',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    show: false, // Don't show until ready
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
    },
  });

  // Load the screen capture HTML file
  let captureHtmlPath;
  if (isDev) {
    // In dev, use process.cwd() or __dirname, but resolve to absolute path
    captureHtmlPath = path.resolve(__dirname, 'screen-capture.html');
    // Fallback: try process.cwd() if __dirname doesn't work
    if (!fs.existsSync(captureHtmlPath)) {
      captureHtmlPath = path.resolve(process.cwd(), 'screen-capture.html');
    }
  } else {
    // In production, load from app path
    captureHtmlPath = path.join(app.getAppPath(), 'screen-capture.html');
  }
  
  console.log('📸 Loading screen capture HTML from:', captureHtmlPath);
  console.log('📸 __dirname:', __dirname);
  console.log('📸 process.cwd():', process.cwd());
  console.log('📸 File exists:', fs.existsSync(captureHtmlPath));
  
  // Check if file exists
  if (!fs.existsSync(captureHtmlPath)) {
    console.error('❌ Screen capture HTML file not found at:', captureHtmlPath);
    // Try alternative paths
    const altPaths = [
      path.resolve(process.cwd(), 'screen-capture.html'),
      path.join(__dirname, 'screen-capture.html'),
      path.resolve('./screen-capture.html')
    ];
    
    for (const altPath of altPaths) {
      if (fs.existsSync(altPath)) {
        console.log('✅ Found file at alternative path:', altPath);
        captureHtmlPath = altPath;
        break;
      }
    }
    
    if (!fs.existsSync(captureHtmlPath)) {
      console.error('❌ Screen capture HTML file not found in any location');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('screen-capture-error', 'Screen capture HTML file not found');
      }
      if (screenCaptureWindow && !screenCaptureWindow.isDestroyed()) {
        screenCaptureWindow.close();
      }
      return;
    }
  }
  
  // Use absolute path for loadFile
  const absolutePath = path.resolve(captureHtmlPath);
  console.log('📸 Loading with absolute path:', absolutePath);
  
  // Read the HTML file and load it as data URL (more reliable)
  try {
    const htmlContent = fs.readFileSync(absolutePath, 'utf8');
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(htmlContent)}`;
    console.log('📸 Loading HTML as data URL');
    
    screenCaptureWindow.loadURL(dataUrl).catch(err => {
      console.error('❌ Failed to load screen capture HTML as data URL:', err);
      // Fallback to loadFile
      console.log('📸 Trying loadFile as fallback');
      screenCaptureWindow.loadFile(absolutePath).catch(fileErr => {
        console.error('❌ Failed to load screen capture HTML:', fileErr);
        console.error('❌ Error details:', fileErr.message, fileErr.code);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('screen-capture-error', 'Failed to load capture window: ' + fileErr.message);
        }
        if (screenCaptureWindow && !screenCaptureWindow.isDestroyed()) {
          screenCaptureWindow.close();
        }
      });
    });
  } catch (readErr) {
    console.error('❌ Failed to read HTML file:', readErr);
    // Fallback to direct file loading
    screenCaptureWindow.loadFile(absolutePath).catch(fileErr => {
      console.error('❌ Failed to load screen capture HTML:', fileErr);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('screen-capture-error', 'Failed to load capture window');
      }
      if (screenCaptureWindow && !screenCaptureWindow.isDestroyed()) {
        screenCaptureWindow.close();
      }
    });
  }

  // Show window when ready
  screenCaptureWindow.once('ready-to-show', () => {
    screenCaptureWindow.center();
    screenCaptureWindow.show();
    screenCaptureWindow.focus();
    console.log('📸 Screen capture window ready');
  });

  // Fallback: Show window after a delay if ready-to-show doesn't fire
  setTimeout(() => {
    if (screenCaptureWindow && !screenCaptureWindow.isDestroyed() && !screenCaptureWindow.isVisible()) {
      console.log('📸 Screen capture window fallback: showing window');
      screenCaptureWindow.center();
      screenCaptureWindow.show();
      screenCaptureWindow.focus();
    }
  }, 500);

  // Handle load errors
  screenCaptureWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    console.error('Screen capture window failed to load:', errorCode, errorDescription);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('screen-capture-error', `Failed to load: ${errorDescription}`);
    }
    if (screenCaptureWindow && !screenCaptureWindow.isDestroyed()) {
      screenCaptureWindow.close();
    }
  });

  screenCaptureWindow.on('closed', () => {
    screenCaptureWindow = null;
  });

  // Set up display media handler for the capture window (like main window)
  screenCaptureWindow.webContents.session.setDisplayMediaRequestHandler(
    (request, callback) => {
      desktopCapturer.getSources({ types: ['window', 'screen'] })
        .then((sources) => {
          const src = sources[0];
          if (src) {
            callback({ video: src });
          } else {
            callback({});
          }
        })
        .catch((err) => {
          console.error('Display media handler error:', err);
          callback({});
        });
    },
    process.platform === 'darwin' ? { useSystemPicker: true } : undefined
  );

  // Handle window source requests using ipcMain.handle
  // Try both methods and combine results for maximum window detection
  // Remove existing handler first to avoid duplicate registration
  ipcMain.removeHandler('get-window-sources');
  ipcMain.handle('get-window-sources', async () => {
    const allSources = new Map(); // Use Map to deduplicate by name
    let hasScreen = false;
    
    // Try desktopCapturer first (usually finds more windows)
    try {
      console.log('📸 Getting window sources via desktopCapturer...');
      
      // Include both screen and window types
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 300, height: 200 }
      });
      
      console.log(`📸 desktopCapturer returned ${sources.length} total sources`);
      console.log(`📋 All desktopCapturer sources:`, sources.map(s => ({ id: s.id, name: s.name })));
      
      // Add screen sources
      const screenSources = sources.filter(s => s.id.startsWith('screen:'));
      if (screenSources.length > 0) {
        hasScreen = true;
      }
      
      // Add ALL window sources
      const windowSources = sources.filter(s => !s.id.startsWith('screen:'));
      windowSources.forEach(source => {
        // Skip only the capture window itself
        if (source.name && source.name.includes('Screen Capture')) {
          console.log(`⏭️ Skipping capture window: ${source.name}`);
          return;
        }
        
        // Use name as key to avoid duplicates
        const key = source.name || source.id;
        if (!allSources.has(key)) {
          allSources.set(key, {
            id: source.id,
            name: source.name || `Window ${source.id}`,
            thumbnail: source.thumbnail ? source.thumbnail.toDataURL() : null,
            nativeId: null
          });
        }
      });
      
      console.log(`✅ desktopCapturer found ${windowSources.length} windows`);
    } catch (err) {
      console.error('❌ desktopCapturer failed:', err.message);
      console.error('❌ Full error:', err);
    }
    
    // Also try node-screenshots to get any windows it can find
    if (nodeScreenshots && process.platform === 'darwin') {
      try {
        console.log('📸 Also trying node-screenshots to find additional windows...');
        const { Window } = nodeScreenshots;
        const windows = Window.all();
        
        console.log(`📸 node-screenshots found ${windows.length} total windows`);
        
        windows.forEach(win => {
          // Skip only the capture window itself
          if (win.title && win.title.includes('Screen Capture')) {
            return;
          }
          
          const windowName = win.title || `Window ${win.id}`;
          const key = windowName;
          
          // Only add if we don't already have it from desktopCapturer
          if (!allSources.has(key)) {
            console.log(`➕ Adding window from node-screenshots: ${windowName}`);
            
            // Try to get thumbnail (synchronously to avoid async issues)
            let thumbnailDataURL = null;
            try {
              const image = win.captureImageSync();
              // Use toPngSync() instead of await toPng() since we're in a forEach
              const pngBuffer = image.toPngSync();
              thumbnailDataURL = 'data:image/png;base64,' + pngBuffer.toString('base64');
            } catch (thumbErr) {
              // Continue without thumbnail
            }
            
            allSources.set(key, {
              id: `window-${win.id}`,
              name: windowName,
              thumbnail: thumbnailDataURL,
              nativeId: win.id
            });
          }
        });
      } catch (err) {
        console.warn('⚠️ node-screenshots also failed:', err.message);
      }
    }
    
    // Build final sources array
    const sourcesData = [];
    
    // Add screen option first
    if (hasScreen || allSources.size > 0) {
      const primaryDisplay = screen.getPrimaryDisplay();
      const displayBounds = primaryDisplay.bounds;
      sourcesData.push({
        id: 'screen-entire',
        name: '🖥️ Entire Screen',
        thumbnail: null,
        nativeId: null,
        isScreen: true,
        x: displayBounds.x,
        y: displayBounds.y,
        width: displayBounds.width,
        height: displayBounds.height
      });
    }
    
    // Add all windows
    allSources.forEach((source) => {
      sourcesData.push(source);
    });
    
    console.log(`✅ Returning ${sourcesData.length} total sources (1 screen + ${allSources.size} windows)`);
    
    if (sourcesData.length === 0) {
      throw new Error('No windows found. Please ensure at least one window is open.');
    }
    
    return sourcesData;
    
    // Fallback to node-screenshots if desktopCapturer fails
    if (nodeScreenshots && process.platform === 'darwin') {
      try {
        console.log('📸 Getting window sources via node-screenshots...');
        const { Window } = nodeScreenshots;
        const windows = Window.all();
        
        if (windows.length === 0) {
          throw new Error('No windows found. Please ensure at least one window is open.');
        }
        
        const sourcesData = [];
      
        // Add "Entire Screen" option first
        const primaryDisplay = screen.getPrimaryDisplay();
        const displayBounds = primaryDisplay.bounds;
        sourcesData.push({
          id: 'screen-entire',
          name: '🖥️ Entire Screen',
          thumbnail: null,
          nativeId: null,
          isScreen: true,
          x: displayBounds.x,
          y: displayBounds.y,
          width: displayBounds.width,
          height: displayBounds.height
        });
        
        console.log(`📸 node-screenshots found ${windows.length} total windows`);
        
        for (const win of windows) {
          try {
            // Skip only the capture window itself
            if (win.title && win.title.includes('Screen Capture')) {
              console.log(`⏭️ Skipping capture window: ${win.title}`);
              continue;
            }
            
            // Log all windows for debugging
            console.log(`📋 Window: id=${win.id}, title="${win.title || '(no title)'}", size=${win.width}x${win.height}`);
            
            // Try to capture a small thumbnail for preview
            let thumbnailDataURL = null;
            try {
              const image = win.captureImageSync();
              const pngBuffer = await image.toPng();
              thumbnailDataURL = 'data:image/png;base64,' + pngBuffer.toString('base64');
            } catch (thumbErr) {
              console.warn(`⚠️ Could not capture thumbnail for window ${win.id}:`, thumbErr.message);
              // Continue without thumbnail
            }
            
            // Add window even if it has no title or thumbnail
            const windowName = win.title || `Window ${win.id}`;
            sourcesData.push({
              id: `window-${win.id}`,
              name: windowName,
              thumbnail: thumbnailDataURL,
              nativeId: win.id, // Store native ID for capture
              x: win.x,
              y: win.y,
              width: win.width,
              height: win.height
            });
          } catch (err) {
            console.error(`❌ Error processing window ${win.id}:`, err.message);
            // Still try to add it if we have basic info
            if (win.id) {
              sourcesData.push({
                id: `window-${win.id}`,
                name: win.title || `Window ${win.id}`,
                thumbnail: null,
                nativeId: win.id,
                x: win.x || 0,
                y: win.y || 0,
                width: win.width || 100,
                height: win.height || 100
              });
            }
          }
        }
        
        console.log(`📸 Found ${sourcesData.length} sources via node-screenshots (1 screen + ${sourcesData.length - 1} windows)`);
        return sourcesData;
      } catch (err) {
        console.warn('⚠️ node-screenshots also failed:', err.message);
        // Fall through to error
      }
    }
    
    // If both methods failed, throw error
    console.error('❌ Both desktopCapturer and node-screenshots failed');
    const errorMsg = 'Failed to get window sources from both methods.';
    
    // Provide helpful error message with instructions
    const helpMessage = 'Screen recording permission is required.\n\n' +
      '1. Open System Settings > Privacy & Security > Screen Recording\n' +
      '2. Find "Interview Copilot AI" (or "Electron" if running in dev mode)\n' +
      '3. Toggle the permission OFF and then ON again\n' +
      '4. Completely quit and restart this app\n\n' +
      'Click "Open Settings" below to go directly to Screen Recording settings.';
    
    throw new Error(helpMessage);
  });
  
  // Handle request to open System Settings
  ipcMain.handle('open-screen-recording-settings', async () => {
    if (process.platform === 'darwin') {
      try {
        // Open System Settings to Screen Recording section
        await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
        return { success: true };
      } catch (err) {
        console.error('Failed to open System Settings:', err);
        return { success: false, error: err.message };
      }
    }
    return { success: false, error: 'Not on macOS' };
  });
  
  // Handle window capture
  // Remove existing handler first to avoid duplicate registration
  ipcMain.removeHandler('capture-window');
  ipcMain.handle('capture-window', async (event, sourceId, nativeId = null, isScreen = false) => {
    // Handle entire screen capture
    if (isScreen || sourceId === 'screen-entire') {
      try {
        console.log('📸 Capturing entire screen...');
        
        // Use desktopCapturer to get screen source
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1920, height: 1080 }
        });
        
        if (sources.length === 0) {
          throw new Error('No screen source found');
        }
        
        const screenSource = sources[0];
        const thumbnail = screenSource.thumbnail;
        if (!thumbnail || thumbnail.isEmpty()) {
          throw new Error('Failed to capture screen');
        }
        
        const screenshotSize = thumbnail.getSize();
        const screenshotDataURL = thumbnail.toDataURL();
        
        console.log('📸 Screen captured, size:', screenshotSize);
        
        return {
          dataURL: screenshotDataURL,
          width: screenshotSize.width,
          height: screenshotSize.height
        };
      } catch (err) {
        console.error('❌ Failed to capture screen:', err);
        throw new Error('Failed to capture screen: ' + err.message);
      }
    }
    
    // Try node-screenshots first if we have a native ID
    if (nodeScreenshots && nativeId && process.platform === 'darwin') {
      try {
        console.log('📸 Capturing window via node-screenshots, nativeId:', nativeId);
        const { Window } = nodeScreenshots;
        const windows = Window.all();
        const win = windows.find(w => w.id === nativeId);
        
        if (!win) {
          throw new Error('Selected window not found');
        }
        
        // Capture full resolution
        const image = await win.captureImage();
        const pngBuffer = await image.toPng();
        const screenshotDataURL = 'data:image/png;base64,' + pngBuffer.toString('base64');
        
        console.log('📸 Window captured via node-screenshots, size:', { width: win.width, height: win.height });
        
        return {
          dataURL: screenshotDataURL,
          width: win.width,
          height: win.height
        };
      } catch (err) {
        console.warn('⚠️ node-screenshots capture failed, falling back to desktopCapturer:', err.message);
        // Fall through to desktopCapturer
      }
    }
    
    // Fallback to desktopCapturer
    try {
      console.log('📸 Capturing window via desktopCapturer:', sourceId);
      
      // Get sources with high resolution (include screen type too)
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 1920, height: 1080 }
      });
      
      const source = sources.find(s => s.id === sourceId);
      if (!source) {
        throw new Error('Selected window not found');
      }
      
      const thumbnail = source.thumbnail;
      if (!thumbnail || thumbnail.isEmpty()) {
        throw new Error('Failed to capture window');
      }
      
      const screenshotSize = thumbnail.getSize();
      const screenshotDataURL = thumbnail.toDataURL();
      
      console.log('📸 Window captured via desktopCapturer, size:', screenshotSize);
      
      return {
        dataURL: screenshotDataURL,
        width: screenshotSize.width,
        height: screenshotSize.height
      };
    } catch (err) {
      console.error('❌ Failed to capture window:', err);
      throw err;
    }
  });

  // Handle crop region selection
  screenCaptureWindow.webContents.on('ipc-message', async (event, channel, ...args) => {
    if (channel === 'screen-capture-region') {
      const { x, y, width, height, screenshotDataURL } = args[0];
      
      try {
        console.log('📸 Cropping region:', { x, y, width, height });
        
        if (!screenshotDataURL) {
          throw new Error('Screenshot data not available');
        }
        
        // Convert data URL to native image
        const fullImage = nativeImage.createFromDataURL(screenshotDataURL);
        
        if (fullImage.isEmpty()) {
          throw new Error('Invalid screenshot data');
        }
        
        // Get actual image size
        const imageSize = fullImage.getSize();
        
        // Coordinates are already in screenshot pixel coordinates
        const finalX = Math.max(0, Math.min(Math.round(x), imageSize.width - 1));
        const finalY = Math.max(0, Math.min(Math.round(y), imageSize.height - 1));
        const finalWidth = Math.max(1, Math.min(Math.round(width), imageSize.width - finalX));
        const finalHeight = Math.max(1, Math.min(Math.round(height), imageSize.height - finalY));
        
        console.log('📸 Final crop coordinates:', { finalX, finalY, finalWidth, finalHeight });
        console.log('📸 Image size:', imageSize);
        
        // Crop the image
        const cropped = fullImage.crop({
          x: finalX,
          y: finalY,
          width: finalWidth,
          height: finalHeight
        });
        
        // Convert to data URL
        const dataURL = cropped.toDataURL();
        
        // Send back to renderer
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('screen-capture-result', dataURL);
        }
        
        console.log('📸 Cropped image sent to main window');
      } catch (err) {
        console.error('❌ Screen capture error:', err);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('screen-capture-error', err.message || 'Failed to capture screen');
        }
      }
      
      // Close capture window
      if (screenCaptureWindow && !screenCaptureWindow.isDestroyed()) {
        screenCaptureWindow.close();
      }
    } else if (channel === 'screen-capture-cancelled') {
      if (screenCaptureWindow && !screenCaptureWindow.isDestroyed()) {
        screenCaptureWindow.close();
      }
    }
  });

  console.log('📸 Screen capture window opened');
});

// App lifecycle
app.whenReady().then(async () => {
  // Pre-trigger screen recording permission on macOS (helps with permission recognition)
  if (process.platform === 'darwin') {
    try {
      // This will trigger the permission dialog if needed, or just verify access
      await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1, height: 1 } });
      console.log('✅ Screen recording permission check passed');
    } catch (err) {
      console.log('ℹ️ Screen recording permission may need to be granted:', err.message);
      // Don't fail app startup - permission will be requested when user tries to capture
    }
  }

  createWindow();

  // Always show dock icon on launch (default state - never persist)
  if (process.platform === 'darwin') {
    app.dock.show();
    console.log('🚢 Dock: VISIBLE on launch (default - icon always in dock)');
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
    } else if (mainWindow) {
      // If window exists but is hidden, show it
      if (!mainWindow.isVisible()) {
        mainWindow.show();
      }
      mainWindow.focus();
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

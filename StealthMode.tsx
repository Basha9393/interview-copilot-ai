import React, { useState, useEffect } from 'react';
import { Eye, MousePointer, Pin, EyeOff, PanelBottom } from 'lucide-react';

declare global {
  interface Window {
    require?: any;
  }
}

export function StealthMode({
  opacity,
  onOpacityChange,
  onStealthCursorActiveChange,
}: {
  opacity: number;
  onOpacityChange: (value: number) => void;
  onStealthCursorActiveChange?: (active: boolean) => void;
}) {
  const [isElectron, setIsElectron] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [clickThrough, setClickThrough] = useState(false);
  const [screenInvisible, setScreenInvisible] = useState(false);
  const [hasDoneFirstPinThisSession, setHasDoneFirstPinThisSession] = useState(false);
  const [dockSupported, setDockSupported] = useState(true);
  const [dockVisible, setDockVisible] = useState(true);

  useEffect(() => {
    // Check if running in Electron
    const electronCheck = typeof window.require !== 'undefined';
    setIsElectron(electronCheck);
    
    if (electronCheck) {
      const ipcRenderer = window.require?.('electron')?.ipcRenderer;
      if (ipcRenderer) {
        const handleClickThroughToggle = (_event: any, enabled: boolean) => {
          setClickThrough(enabled);
        };
        const handleInvisibilityStatus = (_event: any, enabled: boolean) => {
          setScreenInvisible(enabled);
        };
        const handleDockVisibilityChanged = (_event: any, visible: boolean) => {
          setDockVisible(visible);
        };

        ipcRenderer.on('click-through-toggled', handleClickThroughToggle);
        ipcRenderer.on('screen-invisible-status', handleInvisibilityStatus);
        ipcRenderer.on('dock-visibility-changed', handleDockVisibilityChanged);

        // Fetch dock support and saved preference (macOS)
        ipcRenderer.invoke('get-dock-supported').then((supported: boolean) => {
          setDockSupported(!!supported);
          if (supported) {
            return ipcRenderer.invoke('get-dock-preference') as Promise<{ dockVisible: boolean }>;
          }
        }).then((pref?: { dockVisible: boolean }) => {
          if (pref) setDockVisible(pref.dockVisible);
        }).catch(() => {});

        return () => {
          ipcRenderer.removeListener('click-through-toggled', handleClickThroughToggle);
          ipcRenderer.removeListener('screen-invisible-status', handleInvisibilityStatus);
          ipcRenderer.removeListener('dock-visibility-changed', handleDockVisibilityChanged);
        };
      }
    }
  }, []);

  // Stealth cursor: active only when invisibility ON and click-through OFF (disabled in click-through)
  const stealthCursorActive = screenInvisible && !clickThrough;
  useEffect(() => {
    onStealthCursorActiveChange?.(stealthCursorActive);
  }, [stealthCursorActive, onStealthCursorActiveChange]);


  if (!isElectron) {
    return null; // Don't show in browser
  }

  const handleOpacityChange = (value: number) => {
    console.log('🎨 Opacity slider changed to:', value);
    onOpacityChange(value);
    
    // Note: We only change CSS background opacity, not window opacity
    // This keeps text and buttons fully opaque for better readability
    // Window opacity remains at 1.0 (fully opaque)
  };

  const handleAlwaysOnTop = () => {
    const ipcRenderer = window.require?.('electron')?.ipcRenderer;
    if (!ipcRenderer) return;

    const isFirstPinThisSession = !hasDoneFirstPinThisSession && !alwaysOnTop;

    if (isFirstPinThisSession) {
      // First pin click this session: run pin → unpin → pin with 0.3s gaps (resets on app restart)
      setHasDoneFirstPinThisSession(true);
      ipcRenderer.send('set-always-on-top', true);
      setAlwaysOnTop(true);
      setTimeout(() => {
        ipcRenderer.send('set-always-on-top', false);
        setAlwaysOnTop(false);
        setTimeout(() => {
          ipcRenderer.send('set-always-on-top', true);
          setAlwaysOnTop(true);
        }, 300);
      }, 300);
    } else {
      const newValue = !alwaysOnTop;
      setAlwaysOnTop(newValue);
      ipcRenderer.send('set-always-on-top', newValue);
    }
  };

  const handleClickThrough = () => {
    const newValue = !clickThrough;
    setClickThrough(newValue);
    const ipcRenderer = window.require?.('electron')?.ipcRenderer;
    if (ipcRenderer) {
      ipcRenderer.send('set-click-through', newValue);
    }
  };

  const handleScreenInvisible = () => {
    const newValue = !screenInvisible;
    setScreenInvisible(newValue);
    const ipcRenderer = window.require?.('electron')?.ipcRenderer;
    if (ipcRenderer) {
      ipcRenderer.send('set-screen-invisible', newValue);
    }
  };

  const handleDockToggle = () => {
    const ipcRenderer = window.require?.('electron')?.ipcRenderer;
    if (ipcRenderer && dockSupported) {
      ipcRenderer.send('set-dock-visible', !dockVisible);
      setDockVisible(!dockVisible);
    }
  };

  return (
    <>
      {/* Opacity Slider - Direct Inline */}
      <div className="flex items-center gap-2 px-3 py-1.5 bg-[#1a1a1a] border border-[#2d2d2d] rounded-lg" style={{ pointerEvents: 'auto' }}>
        <Eye size={16} className={opacity < 100 ? 'text-purple-400' : 'text-slate-500'} />
        <input
          type="range"
          min="10"
          max="100"
          step="1"
          value={opacity}
          onChange={(e) => {
            const newValue = Number(e.target.value);
            console.log('🎨 Slider onChange fired, value:', newValue);
            handleOpacityChange(newValue);
          }}
          onInput={(e) => {
            const newValue = Number((e.target as HTMLInputElement).value);
            console.log('🎨 Slider onInput fired, value:', newValue);
            handleOpacityChange(newValue);
          }}
          className="w-24 h-1.5 bg-slate-700 rounded-lg appearance-none cursor-pointer opacity-slider"
          style={{
            background: `linear-gradient(to right, #a855f7 0%, #a855f7 ${opacity}%, #374151 ${opacity}%, #374151 100%)`,
            pointerEvents: 'auto',
            zIndex: 10
          }}
          title={`Window Opacity: ${opacity}%`}
        />
        <span className="text-[10px] text-purple-400 font-bold w-8 text-right">{opacity}%</span>
      </div>

      {/* Screen Invisibility Toggle */}
      <button
        onClick={handleScreenInvisible}
        className={`p-1.5 rounded-lg transition-colors ${screenInvisible ? 'text-red-400' : 'text-slate-600'}`}
        title={screenInvisible ? "🔒 INVISIBILITY ON - Hidden from Zoom/Teams\n(Screenshots also blocked)" : "👁️ INVISIBILITY OFF - Visible in Screen Share\n(Click to hide from Zoom/Teams)"}
      >
        <EyeOff size={18} />
      </button>

      {/* Always On Top Toggle */}
      <button
        onClick={handleAlwaysOnTop}
        className={`p-1.5 rounded-lg transition-colors ${alwaysOnTop ? 'text-blue-400' : 'text-slate-600'}`}
        title={alwaysOnTop ? "Always On Top: ON" : "Always On Top: OFF"}
      >
        <Pin size={18} />
      </button>

      {/* Click-Through Toggle */}
      <button
        onClick={handleClickThrough}
        className={`p-1.5 rounded-lg transition-colors ${clickThrough ? 'text-cyan-400' : 'text-slate-600'}`}
        title={clickThrough ? "Click-Through: ON (Shift+C)" : "Click-Through: OFF (Shift+C)"}
      >
        <MousePointer size={18} />
      </button>

      {/* Dock visibility (macOS) - hide/show icon; independent of pin state */}
      {dockSupported && (
        <button
          onClick={handleDockToggle}
          className={`p-1.5 rounded-lg transition-colors ${!dockVisible ? 'text-amber-400' : 'text-slate-600'}`}
          title={dockVisible ? "Hide from Dock (macOS)" : "Show in Dock (macOS)"}
        >
          <PanelBottom size={18} />
        </button>
      )}

      <style>{`
        .opacity-slider::-webkit-slider-thumb {
          appearance: none;
          width: 14px;
          height: 14px;
          border-radius: 50%;
          background: #a855f7;
          cursor: pointer;
          box-shadow: 0 2px 4px rgba(0, 0, 0, 0.3);
        }
        
        .opacity-slider::-moz-range-thumb {
          width: 14px;
          height: 14px;
          border-radius: 50%;
          background: #a855f7;
          cursor: pointer;
          border: none;
          box-shadow: 0 2px 4px rgba(0, 0, 0, 0.3);
        }
      `}</style>
    </>
  );
}

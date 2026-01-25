import React, { useState, useEffect, useRef } from 'react';
import { Play, Pause, Square } from 'lucide-react';

interface SessionTimerProps {
  startTime: number;
  isPaused: boolean;
  totalPausedDuration: number;
  onPause: () => void;
  onResume: () => void;
  onEnd: () => void;
  className?: string;
}

export const SessionTimer: React.FC<SessionTimerProps> = ({
  startTime,
  isPaused,
  totalPausedDuration,
  onPause,
  onResume,
  onEnd,
  className = ''
}) => {
  const [elapsed, setElapsed] = useState(0);
  const intervalRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (isPaused) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      return;
    }

    const updateTimer = () => {
      const now = Date.now();
      const activeTime = now - startTime - totalPausedDuration;
      setElapsed(Math.max(0, activeTime));
    };

    updateTimer();
    intervalRef.current = setInterval(updateTimer, 1000);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    };
  }, [startTime, totalPausedDuration, isPaused]);

  const formatTime = (ms: number): string => {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
      return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  };

  return (
    <div className={`flex items-center gap-4 ${className}`}>
      <div className="flex items-center gap-2">
        <span className="text-lg font-mono font-bold text-green-400">
          ⏱️ {formatTime(elapsed)}
        </span>
        {isPaused && (
          <span className="text-xs text-yellow-400 font-bold uppercase">Paused</span>
        )}
      </div>
      
      <div className="flex items-center gap-2">
        {isPaused ? (
          <button
            onClick={onResume}
            className="flex items-center gap-2 px-3 py-1.5 bg-green-500/20 hover:bg-green-500/30 border border-green-500/50 rounded-lg text-xs font-medium text-green-400 transition-all"
            title="Resume Session"
          >
            <Play size={14} />
            Resume
          </button>
        ) : (
          <button
            onClick={onPause}
            className="flex items-center gap-2 px-3 py-1.5 bg-yellow-500/20 hover:bg-yellow-500/30 border border-yellow-500/50 rounded-lg text-xs font-medium text-yellow-400 transition-all"
            title="Pause Session"
          >
            <Pause size={14} />
            Pause
          </button>
        )}
        
        <button
          onClick={onEnd}
          className="flex items-center gap-2 px-3 py-1.5 bg-red-500/20 hover:bg-red-500/30 border border-red-500/50 rounded-lg text-xs font-medium text-red-400 transition-all"
          title="End Session"
        >
          <Square size={14} />
          End
        </button>
      </div>
    </div>
  );
};

import React, { useState, useEffect } from 'react';
import { Session, SessionUsage, TranscriptEntry } from '../types';
import { useFirestore } from '../hooks/useFirestore';
import { DollarSign, Cpu, Zap, Clock, MessageSquare, Target, BarChart3, Trash2, Eye, FileText, X } from 'lucide-react';

interface DashboardTabProps {
  currentSession: Session | null;
  sessionUsage: SessionUsage;
  firestore: ReturnType<typeof useFirestore>;
  onSessionSelect: (sessionId: string) => void;
}

export const DashboardTab: React.FC<DashboardTabProps> = ({
  currentSession,
  sessionUsage,
  firestore,
  onSessionSelect
}) => {
  const [allSessions, setAllSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedSession, setSelectedSession] = useState<Session | null>(null);
  const [viewingSessionId, setViewingSessionId] = useState<string | null>(null);
  const [transcriptLogs, setTranscriptLogs] = useState<TranscriptEntry[]>([]);
  const [loadingTranscripts, setLoadingTranscripts] = useState(false);

  useEffect(() => {
    loadSessions();
  }, []);

  const loadSessions = async () => {
    setLoading(true);
    try {
      const sessions = await firestore.getAllSessions({ limit: 50 });
      setAllSessions(sessions);
    } catch (err) {
      console.error('Failed to load sessions:', err);
    } finally {
      setLoading(false);
    }
  };

  const formatDuration = (ms: number): string => {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
      return `${hours}h ${minutes}m`;
    }
    return `${minutes}m ${seconds}s`;
  };

  const formatDate = (timestamp: number): string => {
    const date = new Date(timestamp);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays < 7) return `${diffDays}d ago`;
    return date.toLocaleDateString();
  };

  // Calculate analytics
  const totalSessions = allSessions.length;
  const endedSessions = allSessions.filter(s => s.status === 'ended');
  const totalCost = endedSessions.reduce((sum, s) => sum + s.stats.totalCost, 0);
  const avgDuration = endedSessions.length > 0
    ? endedSessions.reduce((sum, s) => sum + s.duration, 0) / endedSessions.length
    : 0;
  const totalMessages = endedSessions.reduce((sum, s) => sum + s.stats.messageCount, 0);
  const mostUsedRole = endedSessions.length > 0
    ? endedSessions.reduce((acc, s) => {
        const role = s.context.role || 'General';
        acc[role] = (acc[role] || 0) + 1;
        return acc;
      }, {} as Record<string, number>)
    : {};

  const topRole = Object.entries(mostUsedRole).sort((a, b) => b[1] - a[1])[0]?.[0] || 'N/A';

  return (
    <div className="h-full overflow-y-auto custom-scrollbar p-10 animate-in fade-in duration-500">
      <div className="max-w-6xl mx-auto space-y-8">
        <header className="flex items-center justify-between">
          <div>
            <h2 className="text-3xl font-bold tracking-tight">Application Management Dashboard</h2>
            <p className="text-slate-500 text-sm mt-1">Session history, analytics, and usage tracking</p>
          </div>
          {!firestore.isAvailable && (
            <div className="px-4 py-2 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
              <p className="text-xs text-yellow-400">
                ⚠️ Firestore not configured. Data stored locally only.
              </p>
            </div>
          )}
        </header>

        {/* Current Session Card */}
        {currentSession && currentSession.status !== 'ended' && (
          <div className="p-6 bg-gradient-to-br from-green-500/10 to-blue-500/10 rounded-3xl border border-green-500/30">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-lg font-bold text-white mb-1">Active Session</h3>
                <p className="text-sm text-slate-400">
                  {currentSession.context.role ? `${currentSession.context.role} • ${currentSession.context.domain || 'General'}` : 'Interview Session'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="px-3 py-1 bg-green-500/20 border border-green-500/50 rounded-lg text-xs font-bold text-green-400">
                  {currentSession.status === 'paused' ? '⏸️ Paused' : '▶️ Active'}
                </span>
              </div>
            </div>
            <div className="grid grid-cols-4 gap-4">
              <div>
                <p className="text-xs text-slate-500 mb-1">Duration</p>
                <p className="text-lg font-bold text-white">{formatDuration(currentSession.duration)}</p>
              </div>
              <div>
                <p className="text-xs text-slate-500 mb-1">Cost</p>
                <p className="text-lg font-bold text-white">${currentSession.stats.totalCost.toFixed(4)}</p>
              </div>
              <div>
                <p className="text-xs text-slate-500 mb-1">Messages</p>
                <p className="text-lg font-bold text-white">{currentSession.stats.messageCount}</p>
              </div>
              <div>
                <p className="text-xs text-slate-500 mb-1">Regenerations</p>
                <p className="text-lg font-bold text-white">{currentSession.stats.regenerationCount}</p>
              </div>
            </div>
          </div>
        )}

        {/* Analytics Overview */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-6">
          <div className="p-6 bg-[#1a1a1a] rounded-3xl border border-[#2d2d2d]">
            <div className="flex items-center justify-between mb-3">
              <div className="p-2 bg-blue-500/10 rounded-lg"><BarChart3 size={20} className="text-blue-500" /></div>
              <span className="text-[10px] uppercase font-black tracking-widest text-slate-500">Total Sessions</span>
            </div>
            <p className="text-3xl font-bold text-white">{totalSessions}</p>
            <p className="text-xs text-slate-500 mt-1">{endedSessions.length} ended</p>
          </div>
          <div className="p-6 bg-[#1a1a1a] rounded-3xl border border-[#2d2d2d]">
            <div className="flex items-center justify-between mb-3">
              <div className="p-2 bg-green-500/10 rounded-lg"><DollarSign size={20} className="text-green-500" /></div>
              <span className="text-[10px] uppercase font-black tracking-widest text-slate-500">Total Cost</span>
            </div>
            <p className="text-3xl font-bold text-white">${totalCost.toFixed(2)}</p>
            <p className="text-xs text-slate-500 mt-1">All-time spending</p>
          </div>
          <div className="p-6 bg-[#1a1a1a] rounded-3xl border border-[#2d2d2d]">
            <div className="flex items-center justify-between mb-3">
              <div className="p-2 bg-purple-500/10 rounded-lg"><Clock size={20} className="text-purple-500" /></div>
              <span className="text-[10px] uppercase font-black tracking-widest text-slate-500">Avg Duration</span>
            </div>
            <p className="text-3xl font-bold text-white">{formatDuration(avgDuration)}</p>
            <p className="text-xs text-slate-500 mt-1">Per session</p>
          </div>
          <div className="p-6 bg-[#1a1a1a] rounded-3xl border border-[#2d2d2d]">
            <div className="flex items-center justify-between mb-3">
              <div className="p-2 bg-orange-500/10 rounded-lg"><Target size={20} className="text-orange-500" /></div>
              <span className="text-[10px] uppercase font-black tracking-widest text-slate-500">Most Used Role</span>
            </div>
            <p className="text-lg font-bold text-white">{topRole}</p>
            <p className="text-xs text-slate-500 mt-1">{totalMessages} total messages</p>
          </div>
        </div>

        {/* Current Session Usage Stats */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="p-6 bg-[#1a1a1a] rounded-3xl border border-[#2d2d2d]">
            <div className="flex justify-between items-start mb-3">
              <div className="p-2 bg-blue-500/10 rounded-lg"><Cpu size={20} className="text-blue-500" /></div>
              <span className="text-[10px] uppercase font-black tracking-widest text-slate-500">Gemini Usage</span>
            </div>
            <div>
              <p className="text-xl font-bold text-white">${sessionUsage.gemini.totalCost.toFixed(4)}</p>
              <div className="flex gap-3 mt-2 text-xs text-slate-500">
                <span>In: {(sessionUsage.gemini.inputTokens / 1000).toFixed(1)}k</span>
                <span>Out: {(sessionUsage.gemini.outputTokens / 1000).toFixed(1)}k</span>
              </div>
            </div>
          </div>
          <div className="p-6 bg-[#1a1a1a] rounded-3xl border border-[#2d2d2d]">
            <div className="flex justify-between items-start mb-3">
              <div className="p-2 bg-purple-500/10 rounded-lg"><Zap size={20} className="text-purple-500" /></div>
              <span className="text-[10px] uppercase font-black tracking-widest text-slate-500">OpenAI Usage</span>
            </div>
            <div>
              <p className="text-xl font-bold text-white">${sessionUsage.openai.totalCost.toFixed(4)}</p>
              <div className="flex gap-3 mt-2 text-xs text-slate-500">
                <span>Tokens: {((sessionUsage.openai.inputTokens + sessionUsage.openai.outputTokens) / 1000).toFixed(1)}k</span>
                <span>Audio: {(sessionUsage.openai.audioSeconds / 60).toFixed(1)}m</span>
              </div>
            </div>
          </div>
          <div className="p-6 bg-[#1a1a1a] rounded-3xl border border-[#2d2d2d]">
            <div className="flex justify-between items-start mb-3">
              <div className="p-2 bg-green-500/10 rounded-lg"><MessageSquare size={20} className="text-green-500" /></div>
              <span className="text-[10px] uppercase font-black tracking-widest text-slate-500">Current Session</span>
            </div>
            <div>
              <p className="text-xl font-bold text-white">${(sessionUsage.gemini.totalCost + sessionUsage.openai.totalCost).toFixed(4)}</p>
              <p className="text-xs text-slate-500 mt-2">{sessionUsage.logs.length} transactions</p>
            </div>
          </div>
        </div>

        {/* Session History */}
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <h3 className="text-lg font-bold text-white">Session History</h3>
            <button
              onClick={loadSessions}
              className="px-4 py-2 bg-[#2d2d2d] hover:bg-[#3d3d3d] rounded-lg text-xs font-medium text-slate-300 transition-all"
            >
              Refresh
            </button>
          </div>
          
          {loading ? (
            <div className="text-center py-12 text-slate-500">Loading sessions...</div>
          ) : allSessions.length === 0 ? (
            <div className="text-center py-12 text-slate-500">
              <p className="text-lg mb-2">No sessions yet</p>
              <p className="text-sm">Start a session to see it here</p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-[#2d2d2d]">
              <table className="w-full text-sm text-left text-slate-400">
                <thead className="text-xs text-slate-200 uppercase bg-[#1a1a1a]">
                  <tr>
                    <th className="px-6 py-4 font-bold">Date/Time</th>
                    <th className="px-6 py-4">Role</th>
                    <th className="px-6 py-4">Duration</th>
                    <th className="px-6 py-4">Messages</th>
                    <th className="px-6 py-4">Cost</th>
                    <th className="px-6 py-4">Status</th>
                    <th className="px-6 py-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#2d2d2d] bg-[#151515]">
                  {allSessions.map((session) => (
                    <tr key={session.id} className="hover:bg-[#1a1a1a] transition-colors cursor-pointer" onClick={() => onSessionSelect(session.id)}>
                      <td className="px-6 py-4">
                        <div className="font-mono text-xs">{formatDate(session.startTime)}</div>
                        <div className="text-[10px] text-slate-600">{new Date(session.startTime).toLocaleString()}</div>
                      </td>
                      <td className="px-6 py-4">
                        <div className="font-medium text-slate-300">{session.context.role || 'General'}</div>
                        <div className="text-xs text-slate-600">{session.context.domain || 'N/A'}</div>
                      </td>
                      <td className="px-6 py-4 font-mono text-xs">{formatDuration(session.duration)}</td>
                      <td className="px-6 py-4">{session.stats.messageCount}</td>
                      <td className="px-6 py-4 font-mono text-white">${session.stats.totalCost.toFixed(4)}</td>
                      <td className="px-6 py-4">
                        <span className={`inline-flex items-center px-2 py-1 rounded-md text-[10px] font-bold uppercase ${
                          session.status === 'active' ? 'bg-green-500/10 text-green-400' :
                          session.status === 'paused' ? 'bg-yellow-500/10 text-yellow-400' :
                          'bg-slate-500/10 text-slate-400'
                        }`}>
                          {session.status}
                        </span>
                      </td>
                      <td className="px-6 py-4 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <button
                            onClick={async (e) => {
                              e.stopPropagation();
                              setViewingSessionId(session.id);
                              setLoadingTranscripts(true);
                              try {
                                const transcripts = await firestore.getTranscriptEntries(session.id);
                                setTranscriptLogs(transcripts);
                              } catch (err) {
                                console.error('Failed to load transcripts:', err);
                              } finally {
                                setLoadingTranscripts(false);
                              }
                            }}
                            className="p-2 hover:bg-[#2d2d2d] rounded-lg transition-colors"
                            title="View Transcript Logs"
                          >
                            <FileText size={14} className="text-slate-400" />
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onSessionSelect(session.id);
                            }}
                            className="p-2 hover:bg-[#2d2d2d] rounded-lg transition-colors"
                            title="View Details"
                          >
                            <Eye size={14} className="text-slate-400" />
                          </button>
                          <button
                            onClick={async (e) => {
                              e.stopPropagation();
                              if (confirm('Delete this session? This action cannot be undone.')) {
                                await firestore.deleteSession(session.id);
                                loadSessions();
                              }
                            }}
                            className="p-2 hover:bg-red-500/20 rounded-lg transition-colors"
                            title="Delete Session"
                          >
                            <Trash2 size={14} className="text-red-400" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Transcript Logs Modal */}
        {viewingSessionId && (
          <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <div className="bg-[#151515] rounded-3xl border border-[#2d2d2d] max-w-4xl w-full max-h-[80vh] flex flex-col">
              <div className="flex items-center justify-between p-6 border-b border-[#2d2d2d]">
                <div>
                  <h3 className="text-xl font-bold text-white">Transcript Logs</h3>
                  <p className="text-sm text-slate-400 mt-1">
                    Session: {allSessions.find(s => s.id === viewingSessionId)?.context.role || 'N/A'}
                  </p>
                </div>
                <button
                  onClick={() => {
                    setViewingSessionId(null);
                    setTranscriptLogs([]);
                  }}
                  className="p-2 hover:bg-[#2d2d2d] rounded-lg transition-colors"
                >
                  <X size={20} className="text-slate-400" />
                </button>
              </div>
              
              <div className="flex-1 overflow-y-auto p-6 custom-scrollbar">
                {loadingTranscripts ? (
                  <div className="text-center py-12 text-slate-500">Loading transcripts...</div>
                ) : transcriptLogs.length === 0 ? (
                  <div className="text-center py-12 text-slate-500">
                    <p className="text-lg mb-2">No transcript logs</p>
                    <p className="text-sm">Transcription logs will appear here as the session progresses</p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {transcriptLogs.map((entry) => (
                      <div
                        key={entry.id}
                        className="p-4 bg-[#1a1a1a] rounded-xl border border-[#2d2d2d]"
                      >
                        <div className="flex items-center justify-between mb-2">
                          <span className={`text-xs font-bold uppercase px-2 py-1 rounded ${
                            entry.speaker === 'Interviewer' 
                              ? 'bg-blue-500/10 text-blue-400' 
                              : entry.speaker === 'Candidate'
                              ? 'bg-green-500/10 text-green-400'
                              : 'bg-slate-500/10 text-slate-400'
                          }`}>
                            {entry.speaker}
                          </span>
                          <span className="text-xs text-slate-500 font-mono">
                            {new Date(entry.timestamp).toLocaleString()}
                          </span>
                        </div>
                        <p className="text-sm text-slate-300 mt-2">{entry.text}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

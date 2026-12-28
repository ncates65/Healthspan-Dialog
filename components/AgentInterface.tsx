import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Mic, MicOff, Loader2, Radio, Search, AlertCircle } from 'lucide-react';
import { AgentState, NewsItem } from '../types';
import { float32ToBase64PCM16, decodeAudioData } from '../services/audioUtils';
import { performSearch } from '../services/geminiService';
import WaveVisualizer from './WaveVisualizer';
import NewsCard from './NewsCard';

const SAMPLE_RATE_IN = 16000;
const SAMPLE_RATE_OUT = 24000;

interface ServerWsMessage {
  type: 'ready' | 'audio' | 'status' | 'news' | 'interrupted' | 'turnComplete' | 'error' | 'closed';
  data?: string;
  state?: AgentState;
  item?: NewsItem;
  message?: string;
}

const AgentInterface: React.FC = () => {
  const [state, setState] = useState<AgentState>(AgentState.IDLE);
  const [newsItems, setNewsItems] = useState<NewsItem[]>([]);
  const [isConnected, setIsConnected] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchingText, setIsSearchingText] = useState(false);

  // Refs for audio and WebSocket handling to avoid stale closures
  const wsRef = useRef<WebSocket | null>(null);
  const audioContextInRef = useRef<AudioContext | null>(null);
  const audioContextOutRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const isReadyRef = useRef<boolean>(false);

  const stopPlayback = useCallback(() => {
    sourcesRef.current.forEach((source) => {
      try {
        source.stop();
      } catch {
        // Ignore already-stopped nodes
      }
    });
    sourcesRef.current.clear();
    nextStartTimeRef.current = 0;
  }, []);

  const cleanup = useCallback(
    (preserveError = false) => {
      isReadyRef.current = false;

      if (processorRef.current) {
        processorRef.current.onaudioprocess = null;
        processorRef.current.disconnect();
        processorRef.current = null;
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      }
      if (audioContextInRef.current) {
        audioContextInRef.current.close().catch(() => {});
        audioContextInRef.current = null;
      }
      if (audioContextOutRef.current) {
        audioContextOutRef.current.close().catch(() => {});
        audioContextOutRef.current = null;
      }

      stopPlayback();

      if (wsRef.current) {
        const ws = wsRef.current;
        wsRef.current = null;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      }

      setIsConnected(false);
      if (!preserveError) {
        setState(AgentState.IDLE);
      }
    },
    [stopPlayback]
  );

  useEffect(() => {
    return () => {
      cleanup();
    };
  }, [cleanup]);

  const handleServerWsMessage = useCallback(
    async (msg: ServerWsMessage) => {
      switch (msg.type) {
        case 'ready': {
          isReadyRef.current = true;
          setIsConnected(true);
          setErrorMessage(null);
          setState(AgentState.LISTENING);
          break;
        }
        case 'status': {
          if (msg.state) {
            setState(msg.state);
          }
          break;
        }
        case 'news': {
          if (msg.item) {
            setNewsItems((prev) => [msg.item!, ...prev]);
          }
          break;
        }
        case 'audio': {
          if (msg.data && audioContextOutRef.current) {
            setState(AgentState.SPEAKING);
            const ctx = audioContextOutRef.current;
            if (ctx.state === 'suspended') {
              await ctx.resume().catch(() => {});
            }

            nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);
            const buffer = await decodeAudioData(msg.data, ctx, SAMPLE_RATE_OUT);
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.connect(ctx.destination);

            source.start(nextStartTimeRef.current);
            nextStartTimeRef.current += buffer.duration;

            sourcesRef.current.add(source);
            source.onended = () => {
              sourcesRef.current.delete(source);
              if (sourcesRef.current.size === 0 && isReadyRef.current) {
                setState(AgentState.LISTENING);
              }
            };
          }
          break;
        }
        case 'interrupted': {
          stopPlayback();
          if (isReadyRef.current) {
            setState(AgentState.LISTENING);
          }
          break;
        }
        case 'error': {
          setErrorMessage(msg.message || 'Voice session error. Please try again.');
          setState(AgentState.ERROR);
          cleanup(true);
          break;
        }
        case 'closed': {
          cleanup();
          break;
        }
        default:
          break;
      }
    },
    [cleanup, stopPlayback]
  );

  const startSession = async () => {
    setErrorMessage(null);

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const inputCtx = new AudioCtx({ sampleRate: SAMPLE_RATE_IN });
    const outputCtx = new AudioCtx({ sampleRate: SAMPLE_RATE_OUT });
    audioContextInRef.current = inputCtx;
    audioContextOutRef.current = outputCtx;

    const mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        sampleRate: SAMPLE_RATE_IN,
      },
    });
    streamRef.current = mediaStream;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/api/live`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    const source = inputCtx.createMediaStreamSource(mediaStream);
    const processor = inputCtx.createScriptProcessor(4096, 1, 1);
    processorRef.current = processor;

    processor.onaudioprocess = (e) => {
      if (!isReadyRef.current || wsRef.current?.readyState !== WebSocket.OPEN) return;
      const inputData = e.inputBuffer.getChannelData(0);
      const base64Audio = float32ToBase64PCM16(inputData);
      wsRef.current.send(JSON.stringify({ type: 'audio', data: base64Audio }));
    };

    source.connect(processor);
    processor.connect(inputCtx.destination);

    ws.onmessage = async (event) => {
      try {
        const parsed = JSON.parse(event.data as string) as ServerWsMessage;
        await handleServerWsMessage(parsed);
      } catch (err) {
        console.error('Failed to parse WebSocket message:', err);
      }
    };

    ws.onerror = () => {
      setErrorMessage('Unable to connect to the live voice service.');
      setState(AgentState.ERROR);
      cleanup(true);
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        cleanup(state === AgentState.ERROR);
      }
    };
  };

  const toggleConnection = async () => {
    if (isConnected || state === AgentState.CONNECTING) {
      cleanup();
      return;
    }

    try {
      setState(AgentState.CONNECTING);
      await startSession();
    } catch (error) {
      console.error('Connection failed', error);
      const message =
        error instanceof DOMException && error.name === 'NotAllowedError'
          ? 'Microphone access was denied. Please allow microphone permissions and try again.'
          : 'Unable to start voice session. Please check your microphone and try again.';
      setErrorMessage(message);
      setState(AgentState.ERROR);
      cleanup(true);
    }
  };

  const handleManualSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchQuery.trim();
    if (!trimmed || isSearchingText) return;

    setIsSearchingText(true);
    setErrorMessage(null);
    try {
      const result = await performSearch(trimmed);
      setNewsItems((prev) => [result.item, ...prev]);
      setSearchQuery('');
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Unable to complete research search right now.'
      );
    } finally {
      setIsSearchingText(false);
    }
  };

  return (
    <div className="flex flex-col lg:flex-row h-[calc(100vh-4rem)] gap-6 p-4 max-w-7xl mx-auto">
      {/* Left Panel: Interaction */}
      <div className="flex-1 flex flex-col bg-white rounded-3xl shadow-xl border border-slate-100 overflow-hidden relative">
        {/* Status Bar */}
        <div className="absolute top-6 left-0 right-0 flex justify-center z-10">
          <div
            className={`px-4 py-1.5 rounded-full text-xs font-semibold tracking-wider flex items-center gap-2 transition-colors duration-300 ${
              state === AgentState.ERROR
                ? 'bg-red-100 text-red-600'
                : state === AgentState.SEARCHING
                  ? 'bg-indigo-100 text-indigo-600'
                  : isConnected
                    ? 'bg-teal-50 text-teal-600'
                    : 'bg-slate-100 text-slate-500'
            }`}
          >
            <div
              className={`w-2 h-2 rounded-full ${
                state === AgentState.LISTENING
                  ? 'bg-teal-500 animate-pulse'
                  : state === AgentState.SPEAKING
                    ? 'bg-green-500'
                    : state === AgentState.SEARCHING
                      ? 'bg-indigo-500 animate-bounce'
                      : state === AgentState.ERROR
                        ? 'bg-red-500'
                        : 'bg-slate-400'
              }`}
            />
            {state}
          </div>
        </div>

        {/* Main Visual Area */}
        <div className="flex-1 flex items-center justify-center bg-gradient-to-b from-slate-50 to-white relative">
          {/* Rings Animation */}
          {isConnected && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none overflow-hidden">
              <div
                className={`absolute w-64 h-64 border border-teal-100 rounded-full transition-all duration-1000 ${
                  state === AgentState.SPEAKING ? 'scale-150 opacity-50' : 'scale-100 opacity-20'
                }`}
              />
              <div
                className={`absolute w-96 h-96 border border-teal-50 rounded-full transition-all duration-1000 delay-100 ${
                  state === AgentState.SPEAKING ? 'scale-125 opacity-40' : 'scale-100 opacity-10'
                }`}
              />
            </div>
          )}

          <div className="text-center z-10 px-8">
            <div className="mb-8">
              <h2 className="text-3xl font-bold text-slate-800 mb-2">Healthspan Agent</h2>
              <p className="text-slate-500">Talk to me about longevity research.</p>
            </div>

            {/* Visualizer */}
            <div className="h-32 w-full flex items-center justify-center mb-8">
              <WaveVisualizer
                isActive={isConnected}
                isSpeaking={state === AgentState.SPEAKING || state === AgentState.LISTENING}
                color={state === AgentState.SEARCHING ? '#6366f1' : '#0d9488'}
              />
            </div>

            {errorMessage && (
              <div
                role="alert"
                className="max-w-md mx-auto flex items-center gap-2 bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-2.5 rounded-xl text-left"
              >
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}
          </div>
        </div>

        {/* Control Bar */}
        <div className="bg-white p-8 pb-12 flex justify-center border-t border-slate-50">
          <button
            onClick={toggleConnection}
            disabled={state === AgentState.CONNECTING}
            aria-label={isConnected ? 'End voice session' : 'Start voice session'}
            className={`
              relative w-20 h-20 rounded-full flex items-center justify-center shadow-lg transition-all duration-300
              ${
                isConnected
                  ? 'bg-red-50 text-red-500 hover:bg-red-100 border-2 border-red-100'
                  : 'bg-[#0000cc] text-white hover:bg-[#0000aa] hover:shadow-teal-200/50 shadow-teal-200/30'
              }
            `}
          >
            {state === AgentState.CONNECTING ? (
              <Loader2 className="w-8 h-8 animate-spin" />
            ) : isConnected ? (
              <MicOff className="w-8 h-8" />
            ) : (
              <Mic className="w-8 h-8" />
            )}
          </button>
        </div>
      </div>

      {/* Right Panel: Feed */}
      <div className="w-full lg:w-[400px] flex flex-col bg-slate-50 rounded-3xl border border-slate-200 overflow-hidden">
        <div className="p-6 bg-white border-b border-slate-100 flex justify-between items-center">
          <div className="flex items-center gap-2">
            <Radio className="w-5 h-5 text-teal-600" />
            <h3 className="font-semibold text-slate-800">Live Research Feed</h3>
          </div>
          <span className="text-xs font-medium bg-slate-100 text-slate-500 px-2 py-1 rounded">
            {newsItems.length} Results
          </span>
        </div>

        <form onSubmit={handleManualSearch} className="p-3 bg-white border-b border-slate-100 flex gap-2">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search longevity topics..."
            aria-label="Search longevity research topics"
            className="flex-1 text-sm bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-teal-500/30 focus:border-teal-500"
          />
          <button
            type="submit"
            disabled={isSearchingText || !searchQuery.trim()}
            aria-label="Search research"
            className="px-3 py-2 rounded-xl bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center justify-center"
          >
            {isSearchingText ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Search className="w-4 h-4" />
            )}
          </button>
        </form>

        <div className="flex-1 overflow-y-auto p-4 space-y-4 scrollbar-hide">
          {newsItems.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-slate-400 text-center p-8">
              <div className="w-16 h-16 bg-slate-100 rounded-full flex items-center justify-center mb-4">
                <Radio className="w-8 h-8 opacity-20" />
              </div>
              <p className="text-sm">
                Ask questions like
                <br />
                "What's the latest on NAD+?"
                <br />
                to see research here.
              </p>
            </div>
          ) : (
            newsItems.map((item) => <NewsCard key={item.id} item={item} />)
          )}
        </div>
      </div>
    </div>
  );
};

export default AgentInterface;

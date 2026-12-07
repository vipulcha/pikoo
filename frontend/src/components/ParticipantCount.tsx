"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import { Participant } from "@/lib/types";

interface ParticipantCountProps {
  participants: Participant[];
  isConnected: boolean;
  hostId?: string | null;  // Only set in host mode
  /** Badge next to the host's name (default "host") */
  hostLabel?: string;
  /** Lets the viewer remove other people (work-with-dev room, developer only) */
  onRemove?: (uniqueId: string) => void;
  myId?: string;
}

interface GroupedParticipant {
  uniqueId: string;
  name: string;
  connectionCount: number;
  /** Their connection dropped (tab in the background, phone locked) and hasn't come back yet */
  away: boolean;
}

export function ParticipantCount({ participants, isConnected, hostId, hostLabel = "host", onRemove, myId }: ParticipantCountProps) {
  const [showList, setShowList] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setShowList(false);
      }
    };

    if (showList) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [showList]);

  // Group participants by uniqueId (same user with multiple tabs = 1 entry); people who
  // are away go after everyone who's here
  const groupedParticipants = useMemo(() => {
    const groups = new Map<string, GroupedParticipant>();

    for (const p of participants) {
      const existing = groups.get(p.uniqueId);
      if (existing) {
        if (!p.away) existing.connectionCount++;
        existing.away = existing.away && !!p.away;
      } else {
        groups.set(p.uniqueId, {
          uniqueId: p.uniqueId,
          name: p.name,
          connectionCount: p.away ? 0 : 1,
          away: !!p.away,
        });
      }
    }

    return Array.from(groups.values()).sort((a, b) => Number(a.away) - Number(b.away));
  }, [participants]);

  const uniqueCount = groupedParticipants.length;

  return (
    <div className="relative" ref={containerRef}>
      <button
        onClick={() => setShowList(!showList)}
        className={`
          h-9 flex items-center gap-2 px-3 sm:px-4 rounded-full bg-white/5 border border-white/10
          hover:bg-white/10 transition-colors cursor-pointer
          ${showList ? "bg-white/10" : ""}
        `}
      >
        {/* Connection status dot */}
        <span 
          className={`
            w-2 h-2 rounded-full transition-colors
            ${isConnected ? "bg-green-400" : "bg-red-400 animate-pulse"}
          `}
        />
        
        {/* People icon */}
        <svg className="w-4 h-4 text-white/60" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M15 19.128a9.38 9.38 0 002.625.372 9.337 9.337 0 004.121-.952 4.125 4.125 0 00-7.533-2.493M15 19.128v-.003c0-1.113-.285-2.16-.786-3.07M15 19.128v.106A12.318 12.318 0 018.624 21c-2.331 0-4.512-.645-6.374-1.766l-.001-.109a6.375 6.375 0 0111.964-3.07M12 6.375a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zm8.25 2.25a2.625 2.625 0 11-5.25 0 2.625 2.625 0 015.25 0z" />
        </svg>
        
        {/* Count */}
        <span className="text-white/80 text-sm font-medium">
          <span className="sm:hidden">{uniqueCount}</span>
          <span className="hidden sm:inline">{uniqueCount} {uniqueCount === 1 ? "person" : "people"}</span>
        </span>
      </button>

      {/* Dropdown list */}
      {showList && (
        <div className="absolute top-full left-0 sm:left-auto sm:right-0 mt-2 w-56 bg-black/90 backdrop-blur-xl border border-white/10 rounded-xl shadow-2xl overflow-hidden animate-fade-in z-50">
          <div className="px-3 py-2 border-b border-white/10">
            <p className="text-xs text-white/50 uppercase tracking-wide">In this room</p>
          </div>
          <ul className="py-1 max-h-48 overflow-y-auto">
            {groupedParticipants.map((participant) => (
              <li
                key={participant.uniqueId}
                className="px-3 py-2 flex items-center gap-2 hover:bg-white/5"
              >
                <span className={`w-6 h-6 rounded-full bg-gradient-to-br from-rose-500 to-purple-500 flex items-center justify-center text-xs font-medium ${participant.away ? "opacity-40 grayscale" : ""}`}>
                  {participant.name.charAt(0).toUpperCase()}
                </span>
                <span className={`text-sm truncate flex-1 ${participant.away ? "text-white/40" : "text-white/80"}`}>
                  {participant.name}
                </span>
                <span className="flex items-center gap-1">
                  {participant.away && (
                    <span className="text-xs text-white/40" title="Their connection dropped, like a tab in the background or a locked phone. They stay listed for up to 30 minutes.">
                      away
                    </span>
                  )}
                  {hostId && participant.uniqueId === hostId && (
                    <span className="text-xs text-amber-400/80 bg-amber-400/10 px-1.5 py-0.5 rounded">{hostLabel}</span>
                  )}
                  {onRemove && participant.uniqueId !== myId && participant.uniqueId !== hostId && (
                    confirmRemove === participant.uniqueId ? (
                      <button
                        onClick={() => { onRemove(participant.uniqueId); setConfirmRemove(null); }}
                        className="text-xs text-white bg-red-500/80 hover:bg-red-500 px-1.5 py-0.5 rounded"
                      >
                        Remove?
                      </button>
                    ) : (
                      <button
                        onClick={() => setConfirmRemove(participant.uniqueId)}
                        title="Remove from the session (they can't rejoin)"
                        className="text-xs text-white/40 hover:text-red-300 px-1.5 py-0.5 rounded hover:bg-white/5"
                      >
                        Remove
                      </button>
                    )
                  )}
                  {participant.connectionCount > 1 && (
                    <span className="text-xs text-white/40 bg-white/5 px-1.5 py-0.5 rounded">
                      {participant.connectionCount} tabs
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

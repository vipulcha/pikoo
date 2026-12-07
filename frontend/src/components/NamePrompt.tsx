"use client";

import { useState, useEffect } from "react";
import { readStored, removeStored, writeStored } from "@/lib/safeStorage";

interface NamePromptProps {
  isOpen: boolean;
  onSubmit: (name: string) => void;
  title?: string;
  subtitle?: string;
  errorMessage?: string;  // External error (e.g., "Name already taken")
}

const STORAGE_KEY = "pikoo_user_name";
const USER_ID_KEY = "pikoo_user_id";
const USER_SECRET_KEY = "pikoo_user_secret";

export function NamePrompt({ isOpen, onSubmit, title = "Enter your name", subtitle, errorMessage }: NamePromptProps) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");

  // Load saved name from localStorage
  useEffect(() => {
    const savedName = readStored(STORAGE_KEY);
    if (savedName) {
      setName(savedName);
    }
  }, []);

  // Show external error
  useEffect(() => {
    if (errorMessage) {
      setError(errorMessage);
    }
  }, [errorMessage]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Please enter your name");
      return;
    }
    
    if (trimmedName.length > 20) {
      setError("Name must be 20 characters or less");
      return;
    }

    // Save to localStorage for future sessions
    writeStored(STORAGE_KEY, trimmedName);
    onSubmit(trimmedName);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/80 backdrop-blur-sm" />
      
      {/* Modal */}
      <div className="relative bg-black/90 border border-white/10 rounded-2xl p-8 w-full max-w-md shadow-2xl animate-slide-up">
        <h2 className="text-2xl font-bold text-white mb-2">{title}</h2>
        {subtitle && (
          <p className="text-white/60 mb-6">{subtitle}</p>
        )}
        
        <form onSubmit={handleSubmit}>
          <input
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError("");
            }}
            placeholder="Your name"
            autoFocus
            className="w-full px-4 py-3 bg-white/5 border border-white/10 rounded-xl text-white placeholder-white/40 focus:outline-none focus:border-white/30 transition-colors"
            maxLength={20}
          />
          
          {error && (
            <p className="text-rose-400 text-sm mt-2">{error}</p>
          )}
          
          <button
            type="submit"
            className="w-full mt-4 py-3 px-6 rounded-xl font-medium bg-gradient-to-r from-rose-500 to-pink-500 hover:from-rose-400 hover:to-pink-400 transition-all shadow-lg shadow-rose-500/25"
          >
            Continue
          </button>
        </form>
      </div>
    </div>
  );
}

// Helper to get saved name
export function getSavedName(): string | null {
  if (typeof window === "undefined") return null;
  return readStored(STORAGE_KEY);
}

// Helper to save name
export function saveName(name: string): void {
  if (typeof window === "undefined") return;
  writeStored(STORAGE_KEY, name);
}

// Helper to clear saved name (used when name is taken)
export function clearSavedName(): void {
  if (typeof window === "undefined") return;
  removeStored(STORAGE_KEY);
}

// Helper to get or create unique user ID (persistent across sessions; for this page
// only if the browser blocks site data)
export function getUserId(): string {
  if (typeof window === "undefined") return "";

  let userId = readStored(USER_ID_KEY);
  if (!userId) {
    // Generate a unique ID
    userId = `user_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
    writeStored(USER_ID_KEY, userId);
  }
  return userId;
}

// Helper to get or create this browser's secret. It's sent only when joining a room,
// so others who can see our user id can't join as us.
export function getUserSecret(): string {
  if (typeof window === "undefined") return "";
  let secret = readStored(USER_SECRET_KEY);
  if (!secret) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    secret = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    writeStored(USER_SECRET_KEY, secret);
  }
  return secret;
}

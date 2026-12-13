// The web process gets its Store here. Whoever builds the VoiceConfirmer registers the same store.
import type { Store } from "@/contracts/types";

export type VoiceDeps = { store: Store };
type G = typeof globalThis & { __voiceDeps?: VoiceDeps };

export const setVoiceDeps = (deps: VoiceDeps) => void ((globalThis as G).__voiceDeps = deps);
export const getVoiceDeps = (): VoiceDeps | undefined => (globalThis as G).__voiceDeps;

import { create } from 'zustand';

/**
 * Whether a voice call is starting or live, for the navigation's Voice place (upgrade plan 5.2): the voice's store sets it,
 * so the always-loaded frame reads one flag and never loads the voice's own code while the Voice module is off.
 */
export const useVoiceCalling = create<{ calling: boolean }>(() => ({ calling: false }));

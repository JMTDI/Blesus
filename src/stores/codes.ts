import { create } from "zustand";

/** Sign-in codes found in recently arrived mail, keyed by `folderId:uid`. */
export const useCodesStore = create<{ codes: Record<string, string> }>(() => ({ codes: {} }));

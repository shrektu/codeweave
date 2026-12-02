import { useEffect, useState } from "react";

import type { SessionWorktreeView } from "../shared/views";

import { useApp } from "./services";

interface LoadedWorktree {
  readonly cwd: string;
  readonly worktree: SessionWorktreeView | null;
}

export function useSessionWorktree(
  cwd: string | null,
): SessionWorktreeView | null {
  const { client } = useApp();
  const [loaded, setLoaded] = useState<LoadedWorktree | null>(null);

  useEffect(() => {
    if (cwd === null) {
      return undefined;
    }
    let active = true;
    const run = async (): Promise<void> => {
      try {
        const worktree = await client.request("worktree/info", { cwd });
        if (active) {
          setLoaded({ cwd, worktree });
        }
      } catch (error: unknown) {
        console.warn("Could not read the session worktree", error);
        if (active) {
          setLoaded({ cwd, worktree: null });
        }
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [client, cwd]);

  return loaded !== null && loaded.cwd === cwd ? loaded.worktree : null;
}

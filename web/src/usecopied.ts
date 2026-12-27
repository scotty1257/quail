import { useCallback, useEffect, useState } from 'react';

/** How long a copy button says "Copied". */
const COPIED_MS = 1500;

/** Whether a copy button has just copied, and what it calls once the clipboard took what it wrote. */
export function useCopied(): [copied: boolean, onCopied: () => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return [copied, useCallback(() => setCopied(true), [])];
}

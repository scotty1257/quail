import { useEffect, useState } from 'react';
import { useTheme, useThemeName } from '../theme';
import { type FlowchartImage, flowchartImage, flowchartKept } from './load';

/**
 * The drawing of a flowchart for the theme the page is in; undefined while there is none, and for a chart that can't
 * be drawn. After a change of theme the drawing before stays until the new one is there, so the block never jumps
 * back to its source for a moment.
 */
export function useFlowchart(source: string | undefined): FlowchartImage | undefined {
  const theme = useTheme();
  const name = useThemeName();
  const [drawn, setDrawn] = useState<{ source: string; image: FlowchartImage | undefined }>();
  const kept = source === undefined ? undefined : flowchartKept(source, theme, name);
  useEffect(() => {
    if (source === undefined) return;
    let gone = false;
    void flowchartImage(source, theme, name).then((image) => {
      if (!gone) setDrawn({ source, image });
    });
    return () => {
      gone = true;
    };
  }, [source, theme, name]);
  if (source === undefined) return undefined;
  return kept ?? (drawn?.source === source ? drawn.image : undefined);
}

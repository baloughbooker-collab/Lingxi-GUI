import type { BrowserWindow } from 'electron';

type Box = { cutout?: boolean; x: number; y: number; width: number; height: number };
type Frost = { sync: (boxes: Box[]) => boolean; dispose: () => void };

// Disabled native topmost ACCENT_ENABLE_BLURBEHIND sibling HWND: on Windows blur/focus
// transitions it can float above mainWindow and obscure chat text. tide.css renders the glass cleanly.
export function createFrost(_win: BrowserWindow): Frost | undefined {
  return undefined;
}

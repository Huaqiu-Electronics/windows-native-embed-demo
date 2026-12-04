import { useEffect, useRef } from 'react';
import type { ReactElement } from 'react';

import type { WorkspaceBounds } from '../../shared/types';

interface NativeViewProps {
  onBounds: (bounds: WorkspaceBounds) => void;
  onFocusRequest: () => void;
}

/**
 * The single measured element. Its bounding rect in CSS pixels is the only thing
 * the native layer needs; the CSS -> physical pixel conversion happens inside the
 * addon, using the host window's DPI.
 */
export function NativeView({ onBounds, onFocusRequest }: NativeViewProps): ReactElement {
  const elementRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = elementRef.current;
    if (element === null) {
      return;
    }

    let frame = 0;
    const measure = (): void => {
      const rect = element.getBoundingClientRect();
      onBounds({
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        devicePixelRatio: window.devicePixelRatio || 1,
      });
    };

    // Coalesce bursts (drag-resize, tab change, maximize) into one sync per frame.
    const schedule = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };

    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    window.addEventListener('resize', schedule);
    schedule();

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [onBounds]);

  return <div className="native-view" ref={elementRef} onMouseDown={onFocusRequest} />;
}

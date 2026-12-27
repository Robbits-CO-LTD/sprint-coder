import { useEffect, useState } from 'react';
import { openSideChat, setQuote } from './actions';

export function TimelineSelection({ taskId }: { taskId: string }) {
  const [selection, setSelection] = useState<{ left: number; top: number; text: string } | null>(
    null,
  );
  useEffect(() => {
    const hide = () => setSelection(null);
    function read() {
      const selected = window.getSelection();
      if (!selected?.rangeCount || selected.isCollapsed) return hide();
      const range = selected.getRangeAt(0);
      const start = range.startContainer;
      const timeline = (start instanceof Element ? start : start.parentElement)?.closest(
        '.timeline-scroll',
      );
      if (!timeline?.contains(range.endContainer)) return hide();
      const text = selected.toString().trim().slice(0, 8000);
      if (!text) return hide();
      const rect = range.getBoundingClientRect();
      setSelection({
        text,
        left: Math.max(8, Math.min(innerWidth - 200, rect.left)),
        top: rect.top > 52 ? rect.top - 44 : Math.min(innerHeight - 44, rect.bottom + 6),
      });
    }
    function keydown(e: KeyboardEvent) {
      if (e.key === 'Escape') hide();
    }
    document.addEventListener('selectionchange', read);
    document.addEventListener('keydown', keydown, true);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      document.removeEventListener('selectionchange', read);
      document.removeEventListener('keydown', keydown, true);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, []);
  if (!selection) return null;
  return (
    <button
      type="button"
      className="side-selection"
      style={{ left: selection.left, top: selection.top }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        setQuote(taskId, selection.text);
        setSelection(null);
        window.getSelection()?.removeAllRanges();
        openSideChat();
      }}
    >
      サイドチャットで聞く
    </button>
  );
}

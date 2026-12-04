import { useEffect, useRef } from 'react';
import type { ReactElement } from 'react';

import type { LogEntry } from '../../shared/types';

interface EventLogProps {
  entries: LogEntry[];
}

export function EventLog({ entries }: EventLogProps): ReactElement {
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const body = bodyRef.current;
    if (body !== null) {
      body.scrollTop = body.scrollHeight;
    }
  }, [entries.length]);

  return (
    <div className="eventlog">
      <div className="eventlog__header">
        <span className="panel__title">Event log</span>
        <span className="eventlog__count">{entries.length} entries</span>
      </div>
      <div className="eventlog__body" ref={bodyRef}>
        {entries.map((entry) => (
          <div
            key={entry.id}
            className={`eventlog__row${entry.level === 'error' ? ' eventlog__row--error' : ''}`}
          >
            <span className="eventlog__time">{entry.at}</span>
            <span className="eventlog__source" data-source={entry.source}>
              {entry.source}
            </span>
            <span className="eventlog__message">{entry.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

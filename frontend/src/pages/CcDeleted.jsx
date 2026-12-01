// Credit Card → "Recently deleted" — every statement that was deleted, with an
// Undo beside each. Opened by ccOpenDeleted in public/js/mdo.js, which fetches
// the list and hands it over through ccDeletedSetReact (null closes); Undo goes
// back to ccUndoDeleted and the list is handed over again once it has run.
//
// Deleting a statement takes its transactions, and the card too when it was the
// card's last one. Undo puts all of them back, which is what keeps Ownership,
// Department and the attached bill on each row.
import { useEffect, useState } from 'react';
import { legacy, css } from '../lib/app.js';

const CARD = 'background:#fff;border-radius:16px;padding:24px 24px 18px;width:min(760px,95vw);max-height:86vh;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.22)';
const TH = 'text-align:left;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.3px;padding:0 10px 8px;white-space:nowrap';
const TD = 'padding:10px;font-size:13px;color:#0f172a;border-top:1px solid #f1f5f9;vertical-align:top';

function Row({ r, busy }) {
  const working = busy === r.archiveId;
  return (
    <tr>
      <td ref={css(TD + ';white-space:nowrap')}>
        <div ref={css('font-weight:600')}>{r.statementDate || '—'}</div>
        {r.period ? <div ref={css('font-size:11px;color:#94a3b8;margin-top:2px')}>{r.period}</div> : null}
      </td>
      <td ref={css(TD)}>
        <div>{r.bank || '—'}</div>
        <div ref={css('font-size:11px;color:#94a3b8;margin-top:2px')}>{r.card || ''}</div>
        {r.cardMissing
          ? <div ref={css('font-size:11px;color:#b45309;font-weight:600;margin-top:3px')}>the card was removed with it — Undo brings it back too</div>
          : null}
      </td>
      <td ref={css(TD + ';white-space:nowrap')}>
        {r.transactions === 0
          ? <span ref={css('color:#94a3b8')}>no transactions</span>
          : `${r.transactions} transaction${r.transactions === 1 ? '' : 's'}`}
      </td>
      <td ref={css(TD + ';white-space:nowrap;font-size:12px;color:#64748b')}>
        <div>{r.deletedBy || '—'}</div>
        <div ref={css('font-size:11px;color:#94a3b8;margin-top:2px')}>{r.deletedAt || ''}</div>
      </td>
      <td ref={css(TD + ';text-align:right;white-space:nowrap')}>
        <button disabled={!!busy} onClick={() => legacy('ccUndoDeleted', r.archiveId)}
          ref={css(`padding:7px 16px;border-radius:8px;border:1.5px solid #bbf7d0;background:${working ? '#f1f5f9' : '#f0fdf4'};color:#15803d;font-size:12px;font-weight:700;cursor:${busy ? 'default' : 'pointer'};font-family:inherit;opacity:${busy && !working ? '.5' : '1'}`)}>
          {working ? 'Putting it back…' : '↩ Undo'}
        </button>
      </td>
    </tr>
  );
}

export default function CcDeleted() {
  const [d, setD] = useState(null);
  useEffect(() => {
    legacy('ccDeletedSetReact', setD);
    return () => legacy('ccDeletedSetReact', null);
  }, []);
  useEffect(() => {
    if (!d) return;
    const esc = e => { if (e.key === 'Escape') legacy('ccCloseDeleted'); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [!!d]);
  if (!d) return null;
  const rows = d.rows || [];
  return (
    <div ref={css('display:flex;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:1100;align-items:center;justify-content:center')}
      onClick={e => { if (e.target === e.currentTarget) legacy('ccCloseDeleted'); }}>
      <div ref={css(CARD)}>
        <div ref={css('display:flex;align-items:flex-start;gap:12px;margin-bottom:16px')}>
          <div ref={css('background:#fef2f2;border-radius:10px;width:40px;height:40px;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:18px')}>🗑</div>
          <div ref={css('flex:1')}>
            <div ref={css('font-size:16px;font-weight:700;color:#0f172a')}>Recently deleted statements</div>
            <div ref={css('font-size:12px;color:#64748b;margin-top:2px')}>
              Undo puts the statement back with every transaction, so Ownership, Department and the attached bill come back as they were.
            </div>
          </div>
          <button onClick={() => legacy('ccCloseDeleted')}
            ref={css('background:#f1f5f9;border:none;border-radius:8px;width:32px;height:32px;font-size:16px;line-height:1;cursor:pointer;color:#475569;flex-shrink:0;font-family:inherit')}>×</button>
        </div>
        {d.error
          ? <div ref={css('padding:28px 10px;text-align:center;color:#dc2626;font-size:13px')}>{`⚠️ ${d.error}`}</div>
          : d.loading
            ? <div ref={css('padding:28px 10px;text-align:center;color:#94a3b8;font-size:13px')}>Loading…</div>
            : !rows.length
              ? <div ref={css('padding:28px 10px;text-align:center;color:#94a3b8;font-size:13px')}>Nothing has been deleted.</div>
              : <div ref={css('overflow:auto;flex:1;margin:0 -4px')}>
                  <table ref={css('width:100%;border-collapse:collapse')}>
                    <thead><tr>
                      <th ref={css(TH)}>Statement</th>
                      <th ref={css(TH)}>Card</th>
                      <th ref={css(TH)}>Holds</th>
                      <th ref={css(TH)}>Deleted by</th>
                      <th ref={css(TH + ';text-align:right')}></th>
                    </tr></thead>
                    <tbody>{rows.map(r => <Row key={r.archiveId} r={r} busy={d.busy} />)}</tbody>
                  </table>
                </div>}
      </div>
    </div>
  );
}

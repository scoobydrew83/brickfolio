'use client';
// Settings → App settings: what used to be only environment variables (lib/config.ts). A value saved here wins; an
// empty field falls back to the server's variable, then the default, both shown as the field's placeholder.
import { useEffect, useState, useTransition } from 'react';
import { appSettings, saveAppSettings, sendTestEmail, type AppSettingField, type AppSettingsInfo } from '@/app/actions';
import { Banner, Button, field, toast } from '../ui';

const h2 = 'text-lg font-extrabold [font-stretch:110%]';
const section = 'space-y-3 border-t border-line pt-6';
const GROUPS: [AppSettingField['group'], string][] = [
  ['keys', 'Service keys'], ['channels', 'Alert channels'], ['email', 'Email'],
  ['alerts', 'Alerts'], ['budgets', 'Sync and API budgets'], ['rebrickable', 'Rebrickable'], ['brickset', 'Brickset'], ['barcodes', 'Barcode scanning'],
  ['downloads', 'Photos and downloads'], ['access', 'MCP and sign-up'], ['links', 'Links'], ['backups', 'Backups and updates'],
];

/** What applies when the field is left empty: the server variable's value, else the default. */
function fallback(f: AppSettingField): string {
  const word = (v: string) => (f.kind === 'switch' ? (v === f.on ? 'on' : 'off') : f.options?.find(([o]) => o === v)?.[1] ?? (v || '—'));
  return f.source === 'variable' ? `${word(f.value)} (server variable)` : `${word(f.defaultText)} (default)`;
}

/** A key: never shown. Typing replaces it; Remove deletes the saved one (the server variable then applies, if set). */
function SecretInput({ f, ready }: { f: AppSettingField; ready: boolean }) {
  const id = `cfg-${f.env}`;
  const state = f.unreadable ? 'Saved, but can’t be read (SETTINGS_SECRET changed): enter it again'
    : f.source === 'saved' ? 'Saved here' : f.source === 'variable' ? 'Set by the server variable' : 'Not set';
  return (
    <>
      <input id={id} name={f.env} type="password" autoComplete="off" spellCheck={false} disabled={!ready} placeholder={f.source === 'default' && !f.unreadable ? '' : '•••••••• (type to replace)'} className={field} />
      <span className="mt-1 flex flex-wrap items-center gap-x-3 text-xs">
        <span className={f.unreadable ? 'text-danger' : 'text-fg-2'}>{state}.</span>
        {(f.source === 'saved' || f.unreadable) && (
          <label className="inline-flex items-center gap-1 text-fg-3"><input type="checkbox" name={`remove:${f.env}`} value="1" /> Remove</label>
        )}
      </span>
    </>
  );
}

function Input({ f }: { f: AppSettingField }) {
  const saved = f.source === 'saved' ? f.value : '';
  const name = f.env, id = `cfg-${f.env}`;
  if (f.kind === 'switch' || f.kind === 'choice') {
    const opts: [string, string][] = f.kind === 'switch' ? [[f.on!, 'On'], [f.off!, 'Off']] : f.options!.filter(([o]) => o !== '');
    return (
      <select id={id} name={name} defaultValue={saved} className={field}>
        <option value="">Not set: {fallback(f)}</option>
        {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    );
  }
  const placeholder = f.source === 'variable' ? f.value : f.kind === 'number' && f.defaultText === 'automatic' ? 'Automatic' : f.defaultText;
  return f.kind === 'number'
    ? <input id={id} name={name} type="number" inputMode="decimal" min={f.min} max={f.max} step={f.step ?? 1} defaultValue={saved} placeholder={placeholder} className={field} />
    : <input id={id} name={name} type={f.format === 'url' ? 'url' : 'text'} defaultValue={saved} placeholder={placeholder || (f.format === 'url' ? 'https://' : '')} className={field} />;
}

function Group({ heading: title, fields, reload, ready, extra }: { heading: string; fields: AppSettingField[]; reload: () => void; ready: boolean; extra?: React.ReactNode }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const save = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const data: Record<string, string> = {};
    for (const f of fields) {
      const v = String(form.get(f.env) ?? '');
      if (f.kind !== 'secret') data[f.env] = v;
      else if (form.get(`remove:${f.env}`)) data[f.env] = ''; // remove the saved key
      else if (v.trim()) data[f.env] = v; // an empty key field leaves it as it is
    }
    setError(null);
    start(async () => {
      const r = await saveAppSettings(data);
      if (!r.ok) return setError(r.error);
      toast.success(`${title} saved.`);
      reload();
    });
  };
  return (
    <form onSubmit={save} className="space-y-3" aria-label={title}>
      <h3 className="text-sm font-semibold text-fg">{title}</h3>
      <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.env} className="text-sm">
            <label htmlFor={`cfg-${f.env}`} className="block">{f.label}{f.unit ? ` (${f.unit})` : ''}</label>
            {f.kind === 'secret' ? <SecretInput f={f} ready={ready} /> : <Input f={f} />}
            <p className="mt-1 text-xs text-fg-3">
              {f.help}{' '}
              {f.kind !== 'secret' && <span className="text-fg-2">{f.source === 'saved' ? 'Saved here.' : f.source === 'variable' ? <>From <code className="rounded-chip bg-muted px-1">{f.env}</code>.</> : 'Default.'}</span>}
              {f.restart && ' Applies after a restart.'}
            </p>
          </div>
        ))}
      </div>
      {error && <Banner kind="error" onDismiss={() => setError(null)}>{error}</Banner>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={pending} aria-label={`Save ${title}`}>Save</Button>
        {extra}
      </div>
    </form>
  );
}

/**
 * Options from lib/config.ts for the given groups, shown next to the feature they belong to (each Settings page passes its
 * groups). `heading` adds a heading and the short note on where values come from; without it the forms sit in the
 * surrounding section.
 */
export function AppSettingsSection({ groups, heading: title, id }: { groups: AppSettingField['group'][]; heading?: string; id?: string }) {
  const [info, setInfo] = useState<AppSettingsInfo | null | undefined>(undefined); // null: not an admin
  const [testing, startTest] = useTransition();
  const [version, setVersion] = useState(0);
  const reload = () => { appSettings().then((f) => { setInfo(f); setVersion((v) => v + 1); }, () => {}); };
  useEffect(reload, []);
  if (info === null) return null;
  const testEmail = (
    <Button disabled={testing} onClick={() => startTest(async () => {
      const r = await sendTestEmail();
      if (r.ok) toast.success('Test email sent to your address.'); else toast.error(r.error);
    })}>Send a test email</Button>
  );
  const needsKey = groups.some((g) => g === 'keys' || g === 'channels' || g === 'email');
  return (
    <section className={title ? section : 'space-y-3'} aria-labelledby={title ? id ?? `cfg-${groups.join('-')}` : undefined} aria-label={title ? undefined : 'Options'}>
      {title && <h2 id={id ?? `cfg-${groups.join('-')}`} className={h2}>{title}</h2>}
      {title && (
        <p className="text-sm text-fg-3">
          A value saved here wins over the server variable; leave a field empty to use the variable or the default, shown in the field.
          {needsKey ? ' Keys are saved encrypted and never shown again.' : ''}
        </p>
      )}
      {info && needsKey && !info.secretReady && (
        <Banner kind="error">
          To save keys, tokens and passwords here, set <code className="rounded-chip bg-muted px-1">SETTINGS_SECRET</code> on the server to 32 or more random
          characters (for example the output of <code className="rounded-chip bg-muted px-1">openssl rand -base64 32</code>) and restart. Keep it safe: without it,
          saved keys can’t be read. Until then, keys come from server variables.
        </Banner>
      )}
      {!info ? <p className="text-sm text-fg-3">Reading…</p> : GROUPS.filter(([g]) => groups.includes(g)).map(([g, heading]) => {
        const list = info.fields.filter((f) => f.group === g);
        return list.length ? <Group key={`${g}-${version}`} heading={groups.length > 1 || !title ? heading : 'Options'} fields={list} reload={reload} ready={info.secretReady} extra={g === 'email' ? testEmail : undefined} /> : null;
      })}
    </section>
  );
}

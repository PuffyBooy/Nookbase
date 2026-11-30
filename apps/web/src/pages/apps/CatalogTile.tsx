import type { AppSort, AppTemplateSource, AppTemplateSummary, ServerSummary } from '@hz/shared';
import { useState, type ReactElement } from 'react';
import { Badge, Tile, Toggle } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { SelectField } from '../../components/SelectField.js';
import {
  APP_CATEGORIES,
  APP_CATEGORY_LABELS,
  groupTemplates,
  templateMeta,
} from '../../lib/apps.js';
import {
  EMPTY_FILTER,
  RAM_OPTIONS,
  SORT_OPTIONS,
  SOURCE_LABELS,
  applyStoreFilter,
  isDefaultFilter,
  monogram,
  ownArchs,
  type StoreFilterState,
} from '../../lib/appstore.js';

/**
 * Catalog (M21, M29): search in German and English (typo tolerant, same code as
 * the core), filters and sort. Without a filter grouped by category.
 */
export function CatalogTile({
  templates,
  servers = [],
  onPick,
}: {
  templates: readonly AppTemplateSummary[];
  servers?: readonly ServerSummary[];
  onPick: (id: string) => void;
}): ReactElement {
  const [f, setF] = useState<StoreFilterState>(EMPTY_FILTER);
  const own = ownArchs(servers);
  const set = (patch: Partial<StoreFilterState>) => setF((x) => ({ ...x, ...patch }));
  const grouped = isDefaultFilter(f);
  const hits = grouped ? [] : applyStoreFilter(templates, f, own);
  const groups = grouped ? groupTemplates(templates, '') : [];
  const sources = [...new Set(templates.map((t) => t.source))];
  return (
    <Tile
      title="App-Store"
      icon="cloud"
      count={grouped ? String(templates.length) : `${hits.length} von ${templates.length}`}
      span={4}
      footer={
        <span className="app-foot-text">
          Antippen, dann führt dich ein Assistent durch · Versionen fest · nur im Tailnet · Daten
          unter ./data/
        </span>
      }
    >
      <div className="hz-form">
        <Field
          label="Suchen"
          type="search"
          value={f.q}
          onChange={(e) => set({ q: e.target.value.slice(0, 100) })}
          placeholder="z. B. Fotos, Passwort, jellyfin"
          autoComplete="off"
          spellCheck={false}
        />
        <div className="app-filter-row">
          <SelectField
            label="Kategorie"
            value={f.category}
            options={[
              { value: '', label: 'Alle' },
              ...APP_CATEGORIES.map((c) => ({ value: c, label: APP_CATEGORY_LABELS[c] })),
            ]}
            onChange={(e) => set({ category: e.target.value as StoreFilterState['category'] })}
          />
        </div>
        <details className="app-wizard-more">
          <summary>Mehr Filter: Bauart, Speicher, Sortierung</summary>
          <div className="hz-form">
            <div className="app-filter-row">
              <SelectField
                label="Architektur"
                value={f.arch}
                options={[
                  { value: '', label: 'Alle' },
                  {
                    value: 'own',
                    label: own.length ? `Meine Server (${own.join(', ')})` : 'Meine Server',
                    disabled: own.length === 0,
                  },
                  { value: 'amd64', label: 'amd64' },
                  { value: 'arm64', label: 'arm64' },
                ]}
                onChange={(e) => set({ arch: e.target.value as StoreFilterState['arch'] })}
              />
              <SelectField
                label="RAM"
                value={f.maxRamMb === null ? '' : String(f.maxRamMb)}
                options={RAM_OPTIONS}
                onChange={(e) => set({ maxRamMb: e.target.value ? Number(e.target.value) : null })}
              />
              <SelectField
                label="Sortierung"
                value={f.sort}
                options={SORT_OPTIONS}
                onChange={(e) => set({ sort: e.target.value as AppSort })}
              />
              {sources.length > 1 ? (
                <SelectField
                  label="Quelle"
                  value={f.source}
                  options={[
                    { value: '', label: 'Alle' },
                    ...sources.map((s) => ({ value: s, label: SOURCE_LABELS[s] })),
                  ]}
                  onChange={(e) => set({ source: e.target.value as AppTemplateSource | '' })}
                />
              ) : null}
            </div>
            <div className="app-filter-row">
              <Toggle
                label="Nur installierte"
                checked={f.installed}
                onChange={(v) => set({ installed: v })}
              />
              <Toggle
                label="Ohne Ausnahmen"
                checked={f.noExceptions}
                onChange={(v) => set({ noExceptions: v })}
              />
            </div>
          </div>
        </details>
        {grouped ? (
          groups.length === 0 ? (
            <p className="app-empty" role="status">
              Keine Vorlagen gefunden.
            </p>
          ) : (
            groups.map((g) => (
              <section key={g.category} className="app-stack" aria-label={g.label}>
                <h3 className="hz-label app-catalog-head">{g.label}</h3>
                <div className="hz-tpl-grid">
                  {g.templates.map((t) => (
                    <TemplateCard key={`${t.source}:${t.id}`} t={t} onPick={onPick} />
                  ))}
                </div>
              </section>
            ))
          )
        ) : hits.length === 0 ? (
          <p className="app-empty" role="status">
            {f.q.trim()
              ? `Keine Vorlage passt zu „${f.q.trim()}“.`
              : 'Keine Vorlage passt zu den Filtern.'}
          </p>
        ) : (
          <div className="hz-tpl-grid">
            {hits.map((t) => (
              <TemplateCard key={`${t.source}:${t.id}`} t={t} onPick={onPick} />
            ))}
          </div>
        )}
      </div>
    </Tile>
  );
}

export function TemplateCard({
  t,
  onPick,
}: {
  t: AppTemplateSummary;
  onPick: (id: string) => void;
}): ReactElement {
  const tags = t.installed > 0 || t.source !== 'builtin' || t.exceptions.length > 0 || t.blocked;
  return (
    <button type="button" className="hz-tpl" onClick={() => onPick(t.id)}>
      <span className="app-tpl-head">
        <span className="app-logo" aria-hidden="true">
          {monogram(t.name)}
        </span>
        <span className="hz-tpl-name">{t.name}</span>
      </span>
      <span className="app-tpl-desc">{t.description}</span>
      <span className="hz-tpl-meta">{templateMeta(t)}</span>
      {tags ? (
        <span className="hz-tpl-req">
          <span className="app-tags">
            {t.source === 'custom' ? <Badge tone="neutral">eigene</Badge> : null}
            {t.source === 'catalog' ? <Badge tone="info">importiert</Badge> : null}
            {t.exceptions.length > 0 ? <Badge tone="warn">Ausnahme</Badge> : null}
            {t.blocked ? <Badge tone="crit">gesperrt</Badge> : null}
          </span>
          {t.installed ? <span>{t.installed}× installiert</span> : null}
        </span>
      ) : null}
    </button>
  );
}

import type { AppSort, AppTemplateSource, AppTemplateSummary, ServerSummary } from '@hz/shared';
import { useState, type ReactElement } from 'react';
import { Badge, Tile, Toggle } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { AppIcon } from '../../components/GameCover.js';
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
  ownArchs,
  type StoreFilterState,
} from '../../lib/appstore.js';
import { useT } from '../../i18n/dict.js';
import { catalogDict } from './i18n.js';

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
  const t = useT(catalogDict);
  const [f, setF] = useState<StoreFilterState>(EMPTY_FILTER);
  const own = ownArchs(servers);
  const set = (patch: Partial<StoreFilterState>) => setF((x) => ({ ...x, ...patch }));
  const grouped = isDefaultFilter(f);
  const hits = grouped ? [] : applyStoreFilter(templates, f, own);
  const groups = grouped ? groupTemplates(templates, '') : [];
  const sources = [...new Set(templates.map((x) => x.source))];
  return (
    <Tile
      title={t('catalog')}
      icon="cloud"
      count={
        grouped
          ? String(templates.length)
          : t('countOf', { n: hits.length, total: templates.length })
      }
      span={4}
      footer={<span className="app-foot-text">{t('footer')}</span>}
    >
      <div className="hz-form">
        <Field
          label={t('search')}
          type="search"
          value={f.q}
          onChange={(e) => set({ q: e.target.value.slice(0, 100) })}
          placeholder={t('searchPlaceholder')}
          autoComplete="off"
          spellCheck={false}
        />
        <div className="app-filter-row">
          <SelectField
            label={t('category')}
            value={f.category}
            options={[
              { value: '', label: t('all') },
              ...APP_CATEGORIES.map((c) => ({ value: c, label: APP_CATEGORY_LABELS[c] })),
            ]}
            onChange={(e) => set({ category: e.target.value as StoreFilterState['category'] })}
          />
        </div>
        <details className="app-wizard-more">
          <summary>{t('moreFilters')}</summary>
          <div className="hz-form">
            <div className="app-filter-row">
              <SelectField
                label={t('arch')}
                value={f.arch}
                options={[
                  { value: '', label: t('all') },
                  {
                    value: 'own',
                    label: own.length ? t('myServersOf', { list: own.join(', ') }) : t('myServers'),
                    disabled: own.length === 0,
                  },
                  { value: 'amd64', label: 'amd64' },
                  { value: 'arm64', label: 'arm64' },
                ]}
                onChange={(e) => set({ arch: e.target.value as StoreFilterState['arch'] })}
              />
              <SelectField
                label={t('ram')}
                value={f.maxRamMb === null ? '' : String(f.maxRamMb)}
                options={RAM_OPTIONS}
                onChange={(e) => set({ maxRamMb: e.target.value ? Number(e.target.value) : null })}
              />
              <SelectField
                label={t('sort')}
                value={f.sort}
                options={SORT_OPTIONS}
                onChange={(e) => set({ sort: e.target.value as AppSort })}
              />
              {sources.length > 1 ? (
                <SelectField
                  label={t('source')}
                  value={f.source}
                  options={[
                    { value: '', label: t('all') },
                    ...sources.map((s) => ({ value: s, label: SOURCE_LABELS[s] })),
                  ]}
                  onChange={(e) => set({ source: e.target.value as AppTemplateSource | '' })}
                />
              ) : null}
            </div>
            <div className="app-filter-row">
              <Toggle
                label={t('onlyInstalled')}
                checked={f.installed}
                onChange={(v) => set({ installed: v })}
              />
              <Toggle
                label={t('noExceptions')}
                checked={f.noExceptions}
                onChange={(v) => set({ noExceptions: v })}
              />
            </div>
          </div>
        </details>
        {grouped ? (
          groups.length === 0 ? (
            <p className="app-empty" role="status">
              {t('noTemplates')}
            </p>
          ) : (
            groups.map((g) => (
              <section key={g.category} className="app-stack" aria-label={g.label}>
                <h3 className="hz-label app-catalog-head">{g.label}</h3>
                <div className="hz-tpl-grid app-app-grid">
                  {g.templates.map((x) => (
                    <TemplateCard key={`${x.source}:${x.id}`} t={x} onPick={onPick} />
                  ))}
                </div>
              </section>
            ))
          )
        ) : hits.length === 0 ? (
          <p className="app-empty" role="status">
            {f.q.trim() ? t('noMatchQuery', { q: f.q.trim() }) : t('noMatchFilter')}
          </p>
        ) : (
          <div className="hz-tpl-grid app-app-grid">
            {hits.map((x) => (
              <TemplateCard key={`${x.source}:${x.id}`} t={x} onPick={onPick} />
            ))}
          </div>
        )}
      </div>
    </Tile>
  );
}

export function TemplateCard({
  t: tpl,
  onPick,
}: {
  t: AppTemplateSummary;
  onPick: (id: string) => void;
}): ReactElement {
  const t = useT(catalogDict);
  const tags =
    tpl.installed > 0 || tpl.source !== 'builtin' || tpl.exceptions.length > 0 || tpl.blocked;
  return (
    <button type="button" className="hz-tpl app-app-card" onClick={() => onPick(tpl.id)}>
      <AppIcon id={tpl.id} name={tpl.name} className="app-app-icon" />
      <span className="app-tpl-head">
        <span className="hz-tpl-name">{tpl.name}</span>
      </span>
      <span className="app-tpl-desc">{tpl.description}</span>
      <span className="hz-tpl-meta">{templateMeta(tpl)}</span>
      {tags ? (
        <span className="hz-tpl-req">
          <span className="app-tags">
            {tpl.source === 'custom' ? <Badge tone="neutral">{t('own')}</Badge> : null}
            {tpl.source === 'catalog' ? <Badge tone="info">{t('imported')}</Badge> : null}
            {tpl.exceptions.length > 0 ? <Badge tone="warn">{t('exception')}</Badge> : null}
            {tpl.blocked ? <Badge tone="crit">{t('blocked')}</Badge> : null}
          </span>
          {tpl.installed ? <span>{t('installedN', { n: tpl.installed })}</span> : null}
        </span>
      ) : null}
    </button>
  );
}

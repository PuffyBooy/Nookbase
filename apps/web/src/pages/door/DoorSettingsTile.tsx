import type { DoorSettings } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Button, Tile, Toggle } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import {
  doorEntityError,
  doorKey,
  doorSettingsKey,
  fetchDoorSettings,
  saveDoorSettings,
  type DoorEntityField,
} from '../../lib/door.js';
import { errorText } from '../../lib/errors.js';
import { fetchWallDevices, wallDevicesKey, type WallDevice } from '../../lib/wall.js';

const FIELDS: { field: DoorEntityField; label: string; placeholder: string; hint: string }[] = [
  {
    field: 'ringEntity',
    label: 'Klingel',
    placeholder: 'event.klingel',
    hint: 'BTicino Intercom: das Ereignis der Klingel. Shelly: der Eingang (binary_sensor).',
  },
  {
    field: 'openerEntity',
    label: 'Türöffner',
    placeholder: 'lock.haustuer',
    hint: 'Schloss mit „Öffnen“, Taster, Shelly-Schalter mit Auto-Aus oder Skript. Ändern braucht einen Code.',
  },
  {
    field: 'cameraEntity',
    label: 'Kamera (optional)',
    placeholder: 'camera.gegensprechanlage',
    hint: 'Für das Bild beim Klingeln. Bilder bleiben nur in der Zentrale. Ändern braucht einen Code.',
  },
  {
    field: 'announceEntity',
    label: 'Ansage auf Echo (optional)',
    placeholder: 'input_text.tuer_ansage',
    hint: 'Die Zentrale schreibt „Es klingelt an der Haustür“ hinein, eine HA-Automation sagt es an.',
  },
  {
    field: 'arrivalEntity',
    label: 'Ankunft (optional)',
    placeholder: 'person.ich',
    hint: 'Standort der HA-Companion-App. Bei „zu Hause“ kommt eine Push „Tür öffnen?“, geöffnet wird nie automatisch.',
  },
];

/**
 * Door settings (module door). The HA entities are typed in (the HA picker only lists
 * controllable entities). Opener, camera and a new wall permission need step-up; api()
 * asks for the code and retries.
 */
export function DoorSettingsTile(): ReactElement {
  const settings = useQuery({
    queryKey: doorSettingsKey,
    queryFn: ({ signal }) => fetchDoorSettings(signal),
  });
  const devices = useQuery({
    queryKey: wallDevicesKey,
    queryFn: ({ signal }) => fetchWallDevices(signal),
  });
  return (
    <Tile span={4} title="Einstellungen" icon="door">
      {settings.data ? (
        <DoorSettingsForm
          // Keyed by the stored values, so a save resets the draft.
          key={JSON.stringify(settings.data)}
          saved={settings.data}
          devices={devices.data ?? []}
        />
      ) : settings.isError ? (
        <FormError title={errorText(settings.error)} />
      ) : (
        <p className="app-empty">Lade Einstellungen …</p>
      )}
    </Tile>
  );
}

function DoorSettingsForm({
  saved,
  devices,
}: {
  saved: DoorSettings;
  devices: WallDevice[];
}): ReactElement {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<DoorSettings>(saved);
  const [entities, setEntities] = useState<Record<DoorEntityField, string>>({
    ringEntity: saved.ringEntity ?? '',
    openerEntity: saved.openerEntity ?? '',
    cameraEntity: saved.cameraEntity ?? '',
    announceEntity: saved.announceEntity ?? '',
    arrivalEntity: saved.arrivalEntity ?? '',
  });
  const [days, setDays] = useState(String(saved.retentionDays));
  const [errors, setErrors] = useState<Partial<Record<DoorEntityField | 'days', string>>>({});
  const save = useMutation({
    mutationFn: saveDoorSettings,
    onSuccess: (next) => {
      qc.setQueryData(doorSettingsKey, next);
      void qc.invalidateQueries({ queryKey: doorKey });
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const next: typeof errors = {};
    for (const f of FIELDS) {
      const err = doorEntityError(f.field, entities[f.field]);
      if (err) next[f.field] = err;
    }
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 30) next.days = '1 bis 30 Tage.';
    setErrors(next);
    if (Object.keys(next).length) return;
    const v = (f: DoorEntityField): string | null => entities[f].trim() || null;
    save.mutate({
      ...draft,
      ringEntity: v('ringEntity'),
      openerEntity: v('openerEntity'),
      cameraEntity: v('cameraEntity'),
      announceEntity: v('announceEntity'),
      arrivalEntity: v('arrivalEntity'),
      retentionDays: n,
      // Devices deleted meanwhile drop out.
      wallOpenDevices: draft.wallOpenDevices.filter((id) => devices.some((d) => d.id === id)),
    });
  }

  function allow(id: string, on: boolean): void {
    setDraft((d) => ({
      ...d,
      wallOpenDevices: on
        ? [...d.wallOpenDevices.filter((x) => x !== id), id]
        : d.wallOpenDevices.filter((x) => x !== id),
    }));
  }

  const err = shownError(save.error);
  return (
    <form className="app-stack" onSubmit={submit} noValidate data-testid="door-settings">
      <ol className="app-howto">
        <li>
          In Home Assistant die Integration „BTicino Intercom“ (HACS) für die Classe 100X
          einrichten. Ohne sie: ein Shelly am Türöffner-Kontakt, eingebaut von einer
          Elektrofachkraft.
        </li>
        <li>Die Entitäten unten eintragen. Die Zentrale spricht nur mit Home Assistant.</li>
      </ol>
      <div className="app-fields">
        {FIELDS.map((f) => (
          <Field
            key={f.field}
            label={f.label}
            mono
            autoComplete="off"
            spellCheck={false}
            maxLength={80}
            placeholder={f.placeholder}
            value={entities[f.field]}
            onChange={(e) => setEntities((x) => ({ ...x, [f.field]: e.target.value }))}
            hint={f.hint}
            error={errors[f.field]}
          />
        ))}
        <Field
          label="Bilder aufheben (Tage)"
          inputMode="numeric"
          value={days}
          onChange={(e) => setDays(e.target.value)}
          hint="Danach werden die Bilder gelöscht. Der Eintrag im Verlauf bleibt."
          error={errors.days}
        />
      </div>
      <Toggle
        label="Klingeln auch in der Ruhezeit"
        hint={
          draft.ringIgnoresQuietHours
            ? 'an · Push und Ansage auch nachts'
            : 'aus · nachts nur Verlauf und Wandkachel'
        }
        checked={draft.ringIgnoresQuietHours}
        onChange={(on) => setDraft((d) => ({ ...d, ringIgnoresQuietHours: on }))}
      />
      <Toggle
        label="Auch an Discord"
        hint={draft.discord ? 'an · nur „Es klingelt“, nie das Bild' : 'aus'}
        checked={draft.discord}
        onChange={(on) => setDraft((d) => ({ ...d, discord: on }))}
      />
      <div className="app-stack">
        <h3 className="hz-label">Wandgeräte dürfen öffnen</h3>
        {devices.length === 0 ? (
          <p className="app-text">Kein Wandgerät eingerichtet (Einstellungen → Wandmodus).</p>
        ) : (
          devices.map((d) => {
            const on = draft.wallOpenDevices.includes(d.id);
            return (
              <Toggle
                key={d.id}
                label={d.name}
                hint={
                  on
                    ? 'an · bis 60 s nach dem Klingeln, mit Code auf dem Tablet'
                    : 'aus · zeigt nur die Klingel-Kachel'
                }
                checked={on}
                onChange={(next) => allow(d.id, next)}
              />
            );
          })
        )}
      </div>
      {err ? <FormError title={err} /> : null}
      <div className="hz-form-actions">
        <Button type="submit" size="sm" disabled={save.isPending}>
          Speichern
        </Button>
      </div>
    </form>
  );
}

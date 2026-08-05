/**
 * Staff panel — hire and fire by role, see the wage bill, and read how well
 * the park is actually covered.
 *
 * Each role gets a demand bar from `staffRoleNeed()`: green means the current
 * headcount is coping, amber and red mean the park is asking for more. That
 * turns "how many janitors do I need?" — a question no seven-year-old wants to
 * do arithmetic for — into a bar you top up.
 */
import { formatCredits } from '@/core/clock';
import { state } from '@/core/store';
import type { StaffRole } from '@/core/types';

import {
  STAFF_ROLES,
  fireStaff,
  hireStaff,
  staffActivity,
  staffCoverage,
  staffJobsDone,
  staffRoleNeed,
  staffRoster,
} from '@/sim/Staff';

import { bar, button, clear, el, healthColour, num, pct, setText, type Bar } from './dom';
import { Panel, section } from './Panel';

interface RoleRow {
  count: HTMLElement;
  wage: HTMLElement;
  need: Bar;
  needText: HTMLElement;
  fire: HTMLButtonElement;
  hire: HTMLButtonElement;
}

export class StaffPanel extends Panel {
  private roleRows = new Map<StaffRole, RoleRow>();
  private coverBar!: Bar;
  private coverText!: HTMLElement;
  private billText!: HTMLElement;
  private roster!: HTMLElement;
  private rosterSig = '';

  constructor(onClose: () => void) {
    super('👷', 'Staff', onClose);
  }

  protected build(): void {
    // --- summary -------------------------------------------------------------
    this.coverBar = bar('', '#4ff0c1', 8);
    this.coverText = el('span.v.num', null, '—');
    this.billText = el('span.v', null, '—');
    this.body.appendChild(
      section(
        'Coverage',
        el(
          'div.need',
          null,
          el('div.hd', null, el('span.n', null, 'How well the park is covered'), this.coverText),
          this.coverBar.root,
        ),
        el('div.rows', null, el('div.row', null, el('span.n', null, 'Monthly wage bill'), this.billText)),
      ),
    );

    // --- roles ---------------------------------------------------------------
    const host = el('div', { style: 'display:flex;flex-direction:column;gap:9px' });
    for (const info of STAFF_ROLES) {
      const count = el('div.val.num', { style: 'font-size:19px;font-weight:700' }, '0');
      const wage = el('div.tiny.muted', null, `${formatCredits(info.wage)}/mo each`);
      const need = bar('', '#4ff0c1', 5);
      const needText = el('span.tiny.muted', null, '');

      const fire = button('btn sm', '−', () => this.fire(info.role), {
        title: `Let a ${info.name.toLowerCase()} go`,
        style: 'width:44px;padding:0',
      });
      const hire = button('btn sm cyan', '+', () => this.hire(info.role), {
        title: `Hire a ${info.name.toLowerCase()}`,
        style: 'width:44px;padding:0',
      });

      const card = el(
        'div',
        {
          style:
            'display:flex;flex-direction:column;gap:7px;padding:10px 12px;border-radius:14px;' +
            'background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06)',
        },
        el(
          'div',
          { style: 'display:flex;align-items:center;gap:10px' },
          el('span', { style: 'font-size:22px' }, info.glyph),
          el(
            'div',
            { style: 'flex:1 1 auto;min-width:0' },
            el('div', { style: 'font-size:13.5px;font-weight:700' }, info.name),
            wage,
          ),
          count,
          fire,
          hire,
        ),
        el('div.tiny.muted', { style: 'line-height:1.35' }, info.blurb),
        el(
          'div',
          { style: 'display:flex;align-items:center;gap:8px' },
          need.root,
          needText,
        ),
      );
      need.root.style.flex = '1 1 auto';

      this.roleRows.set(info.role, { count, wage, need, needText, fire, hire });
      host.appendChild(card);
    }
    this.body.appendChild(section('Roster', host));

    // --- individual staff ----------------------------------------------------
    this.roster = el('div.rows');
    this.body.appendChild(section('On shift', this.roster));
  }

  private hire(role: StaffRole): void {
    hireStaff(role);
    this.refresh();
  }

  private fire(role: StaffRole): void {
    // Let the newest hire go first — the player almost always means "undo".
    let victim = -1;
    for (const s of state.staff.values()) if (s.role === role && s.id > victim) victim = s.id;
    if (victim >= 0) fireStaff(victim);
    this.refresh();
  }

  refresh(): void {
    const cover = staffCoverage();
    this.coverBar.set(cover, healthColour(cover));
    setText(this.coverText, pct(cover));

    const roster = staffRoster();
    let bill = 0;
    for (const info of STAFF_ROLES) {
      const row = this.roleRows.get(info.role);
      if (!row) continue;
      const n = roster[info.role] ?? 0;
      bill += n * info.wage;
      setText(row.count, String(n));
      // `staffRoleNeed` is an absolute headcount demand, so the bar shows how
      // much of that demand the current roster actually covers.
      const need = staffRoleNeed(info.role);
      const covered = need <= 0.35 ? 1 : Math.min(1, n / need);
      row.need.set(covered, healthColour(covered));
      setText(
        row.needText,
        need <= 0.35
          ? 'Not needed yet'
          : covered >= 0.99
            ? 'Well covered'
            : `Wants ${Math.max(1, Math.ceil(need - n))} more`,
      );
      row.fire.disabled = n <= 0;
    }
    setText(this.billText, formatCredits(bill));

    this.refreshRoster();
  }

  private refreshRoster(): void {
    const staff = [...state.staff.values()].sort((a, b) => a.role.localeCompare(b.role) || a.id - b.id);
    const sig = staff.map((s) => `${s.id}:${staffActivity(s.id)}`).join('|');
    if (sig === this.rosterSig) return;
    this.rosterSig = sig;

    clear(this.roster);
    if (staff.length === 0) {
      this.roster.appendChild(
        el('div.row', null, el('span.n.muted', null, 'Nobody on the payroll yet — hire a janitor to start.')),
      );
      return;
    }
    const glyphs = new Map(STAFF_ROLES.map((r) => [r.role, r.glyph]));
    for (const s of staff.slice(0, 24)) {
      this.roster.appendChild(
        el(
          'div.row',
          null,
          el('span', { style: 'font-size:14px' }, glyphs.get(s.role) ?? '👤'),
          el('span.n', null, s.name),
          el('span.tiny.muted', null, staffActivity(s.id)),
          el('span.v.tiny', null, `${num(staffJobsDone(s.id))} jobs`),
        ),
      );
    }
    if (staff.length > 24) {
      this.roster.appendChild(el('div.row', null, el('span.n.muted', null, `…and ${staff.length - 24} more`)));
    }
  }
}

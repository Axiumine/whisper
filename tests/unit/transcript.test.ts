import { describe, expect, it, vi } from 'vitest';
import { Transcript } from '../../src/ui/transcript';

describe('Transcript', () => {
  describe('initial state', () => {
    it('a freshly created transcript has value and committed exactly empty', () => {
      const t = new Transcript();
      expect(t.value).toBe('');
      expect(t.committed).toBe('');
    });

    it('the first meaningful notification on an already-empty value does not fire (initial lastValue is empty)', () => {
      const onChange = vi.fn();
      const t = new Transcript(onChange);

      t.setInterim(''); // value stays '': no real change from the initial state

      expect(t.value).toBe('');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('the first setInterim on an empty transcript produces exactly the tail set', () => {
      const t = new Transcript();
      t.setInterim('first');
      expect(t.value).toBe('first');
    });

    it('the first appendFinal on an empty transcript produces exactly the appended text', () => {
      const t = new Transcript();
      t.appendFinal('first');
      expect(t.value).toBe('first');
      expect(t.committed).toBe('first');
    });
  });

  describe('appendFinal', () => {
    it('trims whitespace around the appended text', () => {
      const t = new Transcript();
      t.appendFinal('  hello  ');
      expect(t.committed).toBe('hello');
    });

    it('ignores empty text: no notification, value unchanged, interim preserved', () => {
      const onChange = vi.fn();
      const t = new Transcript(onChange);
      t.appendFinal('hello');
      t.setInterim('tail');
      onChange.mockClear();

      t.appendFinal('');

      expect(t.value).toBe('hello tail');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('ignores whitespace-only text: no notification, value unchanged, interim preserved', () => {
      const onChange = vi.fn();
      const t = new Transcript(onChange);
      t.appendFinal('hello');
      t.setInterim('tail');
      onChange.mockClear();

      t.appendFinal('   ');

      expect(t.value).toBe('hello tail');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('clears the interim tail in progress', () => {
      const t = new Transcript();
      t.setInterim('interim');
      t.appendFinal('final');
      expect(t.value).toBe('final');
    });

    it('#join: empty base -> no leading space', () => {
      const t = new Transcript();
      t.appendFinal('first');
      expect(t.committed).toBe('first');
    });

    it('#join: base already ending with a space -> no double space', () => {
      const t = new Transcript();
      t.adoptUserEdit('base ');
      t.appendFinal('second');
      expect(t.committed).toBe('base second');
    });

    it('#join: ordinary base -> a single separating space', () => {
      const t = new Transcript();
      t.appendFinal('first');
      t.appendFinal('second');
      expect(t.committed).toBe('first second');
    });
  });

  describe('setInterim', () => {
    it('replaces the provisional tail, does not accumulate', () => {
      const t = new Transcript();
      t.setInterim('one');
      t.setInterim('two');
      expect(t.value).toBe('two');
    });

    it('an empty string removes the interim', () => {
      const t = new Transcript();
      t.appendFinal('base');
      t.setInterim('tail');
      t.setInterim('');
      expect(t.value).toBe('base');
    });
  });

  describe('value / committed', () => {
    it('value is the concatenation of committed and interim', () => {
      const t = new Transcript();
      t.appendFinal('base');
      t.setInterim('tail');
      expect(t.value).toBe('base tail');
    });

    it('committed returns only the consolidated part', () => {
      const t = new Transcript();
      t.appendFinal('base');
      t.setInterim('tail');
      expect(t.committed).toBe('base');
    });
  });

  describe('clear', () => {
    it('empties both committed and interim', () => {
      const t = new Transcript();
      t.appendFinal('base');
      t.setInterim('tail');
      t.clear();
      expect(t.value).toBe('');
      expect(t.committed).toBe('');
    });
  });

  describe('adoptUserEdit', () => {
    it('the text becomes the new committed value, verbatim (not trimmed)', () => {
      const t = new Transcript();
      t.adoptUserEdit('  text with spaces  ');
      expect(t.committed).toBe('  text with spaces  ');
    });

    it('clears the interim in progress', () => {
      const t = new Transcript();
      t.setInterim('interim');
      t.adoptUserEdit('edited');
      expect(t.value).toBe('edited');
    });

    it('notifies via onChange, with the exact value, when the adopted text changes the value', () => {
      const onChange = vi.fn();
      const t = new Transcript(onChange);
      t.appendFinal('base');
      onChange.mockClear();

      t.adoptUserEdit('edited');

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith('edited');
    });

    it('does not notify if the adopted text reproduces the already-notified value', () => {
      const onChange = vi.fn();
      const t = new Transcript(onChange);
      t.appendFinal('same');
      onChange.mockClear();

      t.adoptUserEdit('same');

      expect(t.value).toBe('same');
      expect(onChange).not.toHaveBeenCalled();
    });
  });

  describe('onChange', () => {
    it('no callback: the constructor works and no mutation throws', () => {
      const t = new Transcript();
      expect(() => {
        t.appendFinal('one');
        t.setInterim('two');
        t.setInterim('');
        t.adoptUserEdit('three');
        t.clear();
      }).not.toThrow();
    });

    it('fires only when the joined value truly changes, with the exact count and arguments', () => {
      const onChange = vi.fn();
      const t = new Transcript(onChange);

      t.appendFinal('one'); // '' -> 'one' : changes
      t.setInterim('two'); // 'one' -> 'one two' : changes
      t.setInterim('two'); // same interim, same value : no-op
      t.setInterim(''); // 'one two' -> 'one' : changes
      t.setInterim(''); // already '', value already 'one' : no-op
      t.appendFinal('one'); // 'one' + 'one' = 'one one' : changes (not a no-op)
      t.clear(); // 'one one' -> '' : changes

      expect(onChange).toHaveBeenCalledTimes(5);
      expect(onChange).toHaveBeenNthCalledWith(1, 'one');
      expect(onChange).toHaveBeenNthCalledWith(2, 'one two');
      expect(onChange).toHaveBeenNthCalledWith(3, 'one');
      expect(onChange).toHaveBeenNthCalledWith(4, 'one one');
      expect(onChange).toHaveBeenNthCalledWith(5, '');
    });

    it('appendFinal that reproduces the same value does not notify (a true no-op)', () => {
      const onChange = vi.fn();
      const t = new Transcript(onChange);

      t.appendFinal('one');
      t.setInterim('one'); // value: 'one one'
      onChange.mockClear();

      // committed 'one' + interim 'one' is already 'one one'; consolidating the
      // interim with appendFinal('one') produces the same joined text -> no notification.
      t.appendFinal('one');

      expect(t.value).toBe('one one');
      expect(onChange).not.toHaveBeenCalled();
    });
  });
});

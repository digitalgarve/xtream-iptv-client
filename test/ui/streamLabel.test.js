import { streamLabel } from '../../src/ui/streamLabel.js';

describe('streamLabel', () => {
  test('a channel: its own name', () => {
    expect(streamLabel({ id: 1, name: 'Rai 1 HD' })).toBe('Rai 1 HD');
  });
  test('a version: id, tags and file type', () => {
    expect(streamLabel({ id: 12, ext: 'mkv', tags: ['FHD', 'ITA'] })).toBe('#12 · FHD ITA · mkv');
  });
  test('a version shows its category instead of its stream id', () => {
    const categories = new Map([['kino', '| DE | KINO']]);
    expect(streamLabel({ id: 12, categoryId: 'kino', ext: 'mkv', tags: ['FHD'] }, null, categories)).toBe('| DE | KINO · FHD · mkv');
    expect(streamLabel({ id: 12, categoryId: 'missing', ext: 'mkv' }, null, categories)).toBe('#12 · mkv');
    expect(streamLabel({ id: 12, slot: 1, categoryId: 'kino', ext: 'mkv' }, new Map([[1, 'A'], [2, 'B']]), categories)).toBe('| DE | KINO · mkv · A');
    expect(streamLabel({ id: 12, name: 'News HD', categoryId: 'kino' }, null, categories)).toBe('News HD');
  });
  test('a version without tags', () => {
    expect(streamLabel({ id: 12, ext: 'mp4' })).toBe('#12 · mp4');
    expect(streamLabel({ id: 12 })).toBe('#12');
  });
});

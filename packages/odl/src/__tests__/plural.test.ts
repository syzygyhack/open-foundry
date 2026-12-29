import { expect, it } from 'vitest';
import { pluralOf } from '../index.js';

it.each([
  ['Ward', 'Wards'], ['Facility', 'Facilities'], ['Day', 'Days'], ['Survey', 'Surveys'], ['Bus', 'Buses'], ['Box', 'Boxes'], ['Quiz', 'Quizes'],
  ['Batch', 'Batches'], ['Dish', 'Dishes'], ['Case', 'Cases'], ['SuspiciousActivityReport', 'SuspiciousActivityReports'], ['InventoryRecord', 'InventoryRecords'],
  ['Icd10', 'Icd10s'], ['Entry', 'Entries'], ['DNA', 'DNAs'],
])('the plural of %s is %s', (one, many) => expect(pluralOf(one)).toBe(many));

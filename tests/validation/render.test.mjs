import test from 'node:test';
import assert from 'node:assert/strict';
import { routeFromHref, routeName } from '../../src/validation/render.ts';

test('Discovers only same-site page links, excludes assets and external sites from page discovery', () => {
  const base = 'http://127.0.0.1:4173/';
  assert.equal(routeFromHref('/about/', base), '/about/');
  assert.equal(routeFromHref('details?id=2#section', base), '/details?id=2');
  assert.equal(routeFromHref('https://example.com/about', base), null);
  assert.equal(routeFromHref('/logo.svg', base), null);
});

test('Screenshot names remain unique for similar paths', () => {
  const used = new Map();
  assert.equal(routeName('/', used), 'home');
  assert.equal(routeName('/about/', used), 'about');
  assert.equal(routeName('/about/?section=2', used), 'about-2');
});

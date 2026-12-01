/* global TextEncoder */
// Keep existing install-count keys. Coordinates whose owner or repository cannot be
// represented in the legacy alphabet use a disjoint namespace with lossless parts.
export const registrySlugPattern =
  /^(?:[a-z0-9]+(?:-[a-z0-9]+)*(?:--[a-z0-9]+(?:-[a-z0-9]+)*)+|gh0---[a-f0-9]+(?:--[a-f0-9]+)+)$/;

const legacyPart = (value) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const hexPart = (value) =>
  Array.from(new TextEncoder().encode(value), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );

/** @param {string} repository @param {string} [path] */
export function installMetricSlug(repository, path = '') {
  const repoParts = repository.replace(/^\/|\/$/g, '').split('/');
  const legacyRepo = repoParts.map(legacyPart);
  const pathParts = path.split('/').filter(Boolean);
  if (legacyRepo.some((segment) => !segment)) {
    return `gh0---${[...repoParts.map((segment) => segment.toLowerCase()), ...pathParts]
      .map(hexPart)
      .join('--')}`;
  }
  return [...legacyRepo, ...pathParts.map(legacyPart).filter(Boolean)].join('--');
}

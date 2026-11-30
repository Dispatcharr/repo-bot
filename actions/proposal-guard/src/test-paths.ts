// Match Dispatcharr's Python test packages and frontend test directories.
export function isTestPath(path: string): boolean {
  const parts = path.split('/')
  if (parts[0] === 'tests' && parts.length > 1) return true
  if (parts[0] === 'core' && parts[1] === 'tests' && parts.length > 2) return true
  if (parts[0] === 'apps' && parts.slice(1, -1).includes('tests')) return true
  if (parts[0] === 'frontend' && parts[1] === 'src') {
    return parts[2] === 'test' || parts.slice(2, -1).includes('__tests__')
  }
  return false
}

export interface FileNode {
  name: string
  path: string
  directory: boolean
  children: FileNode[]
}

type Branch = Omit<FileNode, "children"> & { children: Map<string, Branch> }

export function fileTree(paths: Iterable<string>): FileNode[] {
  const root = new Map<string, Branch>()
  for (const path of paths) {
    let children = root, prefix = ""
    const parts = path.split("/")
    for (const [i, name] of parts.entries()) {
      prefix = prefix ? `${prefix}/${name}` : name
      const directory = i < parts.length - 1
      // a deleted file and its replacement directory may share a path
      const key = directory ? `${name}/` : name
      if (!children.has(key)) children.set(key, { name, path: prefix, directory, children: new Map() })
      children = children.get(key)!.children
    }
  }
  function sorted(children: Map<string, Branch>): FileNode[] {
    return [...children.values()]
      .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
      .map(node => ({ ...node, children: sorted(node.children) }))
  }
  return sorted(root)
}

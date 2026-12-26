declare global {
  const Zotero: any;
  const Services: any;
  const Components: any;
  const IOUtils: {
    exists(path: string): Promise<boolean>;
    readUTF8(path: string): Promise<string>;
    writeUTF8(path: string, data: string): Promise<number>;
    makeDirectory(path: string, options?: { ignoreExisting?: boolean }): Promise<void>;
    move(source: string, dest: string): Promise<void>;
    remove(path: string, options?: { ignoreAbsent?: boolean }): Promise<void>;
    getChildren(path: string): Promise<string[]>;
  };
  const PathUtils: {
    join(...parts: string[]): string;
    parent(path: string): string;
  };
  const _globalThis: any;
}

export {};

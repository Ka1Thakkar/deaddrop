/** Picking the sync folder, and remembering it between visits. */

type Permission = (options: { mode: "readwrite" }) => Promise<PermissionState>;

/** Chromium's additions, which TypeScript does not describe. */
interface PickedFolder extends FileSystemDirectoryHandle {
  queryPermission?: Permission;
  requestPermission?: Permission;
}
type Picker = (options: { id: string; mode: "readwrite" }) => Promise<PickedFolder>;

const picker = (globalThis as { showDirectoryPicker?: Picker }).showDirectoryPicker;

export const canPickFolder = picker !== undefined;

export async function pickFolder(device: string): Promise<FileSystemDirectoryHandle | undefined> {
  try {
    const folder = await picker!({ id: "notes", mode: "readwrite" });
    await store("readwrite", (handles) => handles.put(folder, device));
    return folder;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return undefined;
    throw error;
  }
}

export async function savedFolder(device: string): Promise<{ folder: FileSystemDirectoryHandle; allowed: boolean } | undefined> {
  const folder = await store<PickedFolder | undefined>("readonly", (handles) => handles.get(device));
  if (!folder) return undefined;
  return { folder, allowed: (await folder.queryPermission?.({ mode: "readwrite" })) !== "prompt" };
}

/** Browsers ask the user only in answer to a click. */
export async function askPermission(folder: PickedFolder): Promise<boolean> {
  return (await folder.requestPermission?.({ mode: "readwrite" })) !== "denied";
}

function store<T>(mode: IDBTransactionMode, use: (handles: IDBObjectStore) => IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open("notes-folders", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("handles");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const request = use(opening.result.transaction("handles", mode).objectStore("handles"));
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error);
      request.transaction!.oncomplete = () => opening.result.close();
    };
  });
}

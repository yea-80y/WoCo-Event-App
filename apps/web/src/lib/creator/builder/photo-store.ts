/** One named IndexedDB store of photos that live only in this browser: too big for localStorage. */
export function photoStore(dbName: string) {
  const STORE = "photos";
  return function store<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(dbName, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(STORE);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        // A photo the browser finds too big is thrown here, outside the promise: unanswered, nobody is told.
        try {
          const tx = db.transaction(STORE, mode);
          const req = run(tx.objectStore(STORE));
          // Resolved on the commit: a full disk fails the transaction after the request succeeded.
          tx.oncomplete = () => { db.close(); resolve(req.result); };
          tx.onabort = () => { db.close(); reject(tx.error ?? req.error); };
        } catch (e) {
          db.close();
          reject(e);
        }
      };
    });
  };
}

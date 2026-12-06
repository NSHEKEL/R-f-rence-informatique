export interface ReceiptStorage {
  keys(): Promise<string[]>;
  getItem(key: string): Promise<string | null>;
  compareAndSwap(key: string, before: string | null, after: string): Promise<boolean>;
}

let connection: Promise<IDBDatabase> | undefined;
function database() {
  return connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("easygest-receipts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("tickets");
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); connection = undefined; };
      resolve(db);
    };
    request.onerror = () => { connection = undefined; reject(request.error); };
    request.onblocked = () => { connection = undefined; reject(new Error("Stockage des tickets indisponible : autre fenêtre ouverte.")); };
  });
}

function transaction(db: IDBDatabase, mode: IDBTransactionMode) {
  try { return db.transaction("tickets", mode, { durability: "strict" }); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return db.transaction("tickets", mode);
  }
}

const store: ReceiptStorage = {
  async keys() {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = transaction(db, "readonly"), request = tx.objectStore("tickets").getAllKeys();
      tx.oncomplete = () => resolve(request.result.map(String));
      tx.onabort = () => reject(tx.error ?? new Error("Lecture des tickets interrompue"));
      tx.onerror = () => reject(tx.error);
    });
  },
  async getItem(key) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = transaction(db, "readonly"), request = tx.objectStore("tickets").get(key);
      tx.oncomplete = () => resolve(request.result ?? null);
      tx.onabort = () => reject(tx.error ?? new Error("Lecture du ticket interrompue"));
      tx.onerror = () => reject(tx.error);
    });
  },
  async compareAndSwap(key, before, after) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = transaction(db, "readwrite"), tickets = tx.objectStore("tickets"), request = tickets.get(key);
      let changed = false;
      request.onsuccess = () => {
        if ((request.result ?? null) !== before) return;
        tickets.put(after, key);
        changed = true;
      };
      tx.oncomplete = () => resolve(changed);
      tx.onabort = () => reject(tx.error ?? new Error("Ticket non enregistré : transaction interrompue"));
      tx.onerror = () => reject(tx.error);
    });
  },
};

export function durableReceiptStorage() { return store; }

// Non-secret settings and the framing policy. Pairing credentials live in Asset Store.
export default {
  async getAllKeys(): Promise<string[]> {
    return Object.keys(localStorage)
  },
  async removeItem(key: string): Promise<void> {
    localStorage.removeItem(key)
  },
  async getItem(key: string): Promise<string | null> {
    return localStorage.getItem(key)
  },
  async setItem(key: string, value: string): Promise<void> {
    localStorage.setItem(key, value)
  }
}

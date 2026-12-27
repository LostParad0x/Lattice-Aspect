/** Only the verified download page may cross the service boundary. No installer URLs or keys. */
export interface UpdateStatus {
  shared: boolean;
  current?: string;
  latest?: string;
  available: boolean;
  notes?: string;
  checkedAt?: string;
  error?: string;
  release?: boolean;
  sourceConfigured?: boolean;
  enabled?: boolean;
  downloadPage?: string;
  message?: string;
}

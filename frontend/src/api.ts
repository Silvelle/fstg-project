export class ApiError extends Error {
  constructor(public status: number, public code: string, public detail?: string) {
    super(code);
  }
}

export async function api<T>(path: string, method = "GET", data?: object): Promise<T> {
  const multipart = data instanceof FormData;
  const response = await fetch(`/api/v1${path}`, {
    method,
    headers: data && !multipart ? { "Content-Type": "application/json" } : undefined,
    body: multipart ? data : data ? JSON.stringify(data) : undefined,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, body?.error ?? "request_failed", body?.detail);
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

export type User = {
  id: number;
  login: string;
  name: string;
  department: string;
  role: keyof typeof roles;
  approvalOrder: number | null;
  mustChangePassword: boolean;
};

export const roles = {
  dispatcher: "Диспетчер",
  approver: "Согласующий",
  transport: "Специалист транспортного отдела",
  admin: "Администратор",
};

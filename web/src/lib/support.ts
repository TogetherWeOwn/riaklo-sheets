export function reportProblemHref(requestId?: string) {
  return requestId ? `/support/report?requestId=${encodeURIComponent(requestId)}` : '/support/report';
}

export function validRequestId(value: string) {
  return /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

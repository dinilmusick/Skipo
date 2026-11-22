import { LuthOidcGate, type LuthOidcGateProps } from '@ultrst-armada/floks/auth';
export function AuthPage(props: LuthOidcGateProps) {
  return <LuthOidcGate {...props} />;
}

'use client';
import React from 'react';
import { LuthOidcGate, type AuthResult } from '@ultrst-armada/floks/auth';
export interface LoginGateProps {
  appName?: string;
  applicationId?: string;
  onSuccess: (result: AuthResult) => void;
}
export const LoginGate: React.FC<LoginGateProps> = ({
  appName = 'SKIPO APP', onSuccess,
}) => <LuthOidcGate appName={appName}
  authenticatedContent={<p role="status">Restoring verified workspace…</p>}
  onAuthenticated={user => onSuccess({ success: true, user })}
  onContinueAsGuest={() => onSuccess({ success: true, user: null })}
/>;

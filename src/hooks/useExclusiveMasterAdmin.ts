import { useEffect, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { Database } from '../services/db';
import { auth, isExclusiveMasterAdminSession } from '../services/firebase';

/**
 * Hook reativo que verifica se a sessão ativa pertence exclusivamente ao
 * usuário Master Admin (`romeujr.suporte@gmail.com`), validando tanto o
 * usuário local quanto a sessão autenticada no Firebase Authentication.
 */
export function useExclusiveMasterAdmin(): boolean {
  const [isExclusiveMaster, setIsExclusiveMaster] = useState<boolean>(() =>
    isExclusiveMasterAdminSession(Database.getCurrentUser())
  );

  useEffect(() => {
    const refresh = () => {
      setIsExclusiveMaster(isExclusiveMasterAdminSession(Database.getCurrentUser()));
    };

    refresh();
    const unsubDb = Database.subscribe(refresh);
    const unsubAuth = onAuthStateChanged(auth, refresh);

    return () => {
      unsubDb();
      unsubAuth();
    };
  }, []);

  return isExclusiveMaster;
}

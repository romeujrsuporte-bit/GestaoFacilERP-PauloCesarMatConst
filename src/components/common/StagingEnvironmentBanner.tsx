import React from 'react';
import {
  IS_STAGING_ENV,
  FIREBASE_PROJECT_ID,
  STAGING_ENVIRONMENT_BANNER_TEXT,
} from '../../services/firebase';

export interface StagingEnvironmentBannerProps {
  isStaging?: boolean;
  projectId?: string;
}

export const StagingEnvironmentBanner: React.FC<StagingEnvironmentBannerProps> = ({
  isStaging = IS_STAGING_ENV,
  projectId = FIREBASE_PROJECT_ID,
}) => {
  if (!isStaging) return null;
  return (
    <div
      role="status"
      aria-label="Ambiente de homologação"
      data-testid="staging-environment-banner"
      className="w-full bg-amber-950 text-amber-100 border-b border-amber-700/80 px-3 py-1.5 text-[11px] font-bold tracking-wide flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 select-none z-50"
    >
      <span className="inline-flex items-center gap-1.5">
        <span className="w-2 h-2 rounded-full bg-amber-400 shrink-0" aria-hidden="true" />
        <span>{STAGING_ENVIRONMENT_BANNER_TEXT}</span>
      </span>
      {projectId && (
        <span className="text-[10px] font-medium text-amber-300/90 hidden sm:inline">
          Projeto: {projectId}
        </span>
      )}
    </div>
  );
};

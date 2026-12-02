import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react';

const MONTHS_PT = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

const WEEKDAYS_PT = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];

export function isoToBrDate(iso?: string | null): string {
  if (!iso) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) return '';
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function brToIsoDate(br?: string | null): string | null {
  if (!br) return null;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(br.trim());
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function applyBrDateMask(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
}

function getTodayIsoLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

interface DateInputBRProps {
  value: string; // ISO YYYY-MM-DD ou ''
  onChange: (isoValue: string) => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  align?: 'left' | 'right';
  ariaLabel?: string;
}

export const DateInputBR: React.FC<DateInputBRProps> = ({
  value,
  onChange,
  placeholder = 'dd/mm/aaaa',
  className = '',
  disabled = false,
  align = 'right',
  ariaLabel,
}) => {
  const [textValue, setTextValue] = useState<string>(() => isoToBrDate(value));
  const [isOpen, setIsOpen] = useState(false);
  const [isInvalid, setIsInvalid] = useState(false);

  const initialRefDate = useMemo(() => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
    if (match) {
      return { year: Number(match[1]), month: Number(match[2]) - 1 };
    }
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  }, [value]);

  const [viewYear, setViewYear] = useState<number>(initialRefDate.year);
  const [viewMonth, setViewMonth] = useState<number>(initialRefDate.month);

  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTextValue(isoToBrDate(value));
    setIsInvalid(false);
  }, [value]);

  useEffect(() => {
    if (!isOpen) return;
    setViewYear(initialRefDate.year);
    setViewMonth(initialRefDate.month);
  }, [isOpen, initialRefDate.year, initialRefDate.month]);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const handleTextChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const masked = applyBrDateMask(e.target.value);
    setTextValue(masked);

    if (masked === '') {
      setIsInvalid(false);
      if (value !== '') onChange('');
      return;
    }

    if (masked.length === 10) {
      const parsedIso = brToIsoDate(masked);
      if (parsedIso) {
        setIsInvalid(false);
        onChange(parsedIso);
      } else {
        setIsInvalid(true);
      }
    } else {
      setIsInvalid(false);
    }
  };

  const handleBlur = () => {
    if (textValue.trim() === '') {
      setIsInvalid(false);
      if (value !== '') onChange('');
      return;
    }
    const parsedIso = brToIsoDate(textValue);
    if (parsedIso) {
      setIsInvalid(false);
      if (parsedIso !== value) onChange(parsedIso);
      setTextValue(isoToBrDate(parsedIso));
    } else {
      // Restaura último valor válido para não deixar texto inválido travado
      setTextValue(isoToBrDate(value));
      setIsInvalid(false);
    }
  };

  const handlePrevMonth = () => {
    if (viewMonth === 0) {
      setViewMonth(11);
      setViewYear((y) => y - 1);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (viewMonth === 11) {
      setViewMonth(0);
      setViewYear((y) => y + 1);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const handleSelectDay = (day: number) => {
    const iso = `${String(viewYear).padStart(4, '0')}-${String(viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    onChange(iso);
    setTextValue(isoToBrDate(iso));
    setIsInvalid(false);
    setIsOpen(false);
  };

  const calendarCells = useMemo(() => {
    const firstWeekday = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells: Array<number | null> = [];
    for (let i = 0; i < firstWeekday; i++) {
      cells.push(null);
    }
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push(d);
    }
    return cells;
  }, [viewYear, viewMonth]);

  const todayIso = getTodayIsoLocal();

  return (
    <div ref={containerRef} className="relative w-full">
      <input
        type="text"
        inputMode="numeric"
        maxLength={10}
        disabled={disabled}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={textValue}
        onChange={handleTextChange}
        onBlur={handleBlur}
        className={`w-full bg-slate-50 border rounded-lg py-2 pl-2.5 pr-8 font-medium text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-400 disabled:opacity-60 ${
          isInvalid ? 'border-rose-400 bg-rose-50/50' : 'border-slate-200'
        } ${className}`}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => setIsOpen((prev) => !prev)}
        className="absolute inset-y-0 right-0 px-2 flex items-center justify-center text-slate-500 hover:text-blue-600 disabled:opacity-50 cursor-pointer"
        title="Abrir calendário"
        tabIndex={-1}
      >
        <Calendar size={14} />
      </button>

      {isOpen && !disabled && (
        <div
          className={`absolute z-50 mt-1.5 w-64 bg-white rounded-xl border border-slate-200 shadow-xl p-3 text-xs ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {/* Cabeçalho Mês/Ano */}
          <div className="flex items-center justify-between gap-1 mb-2">
            <button
              type="button"
              onClick={handlePrevMonth}
              className="p-1 rounded-lg hover:bg-slate-100 text-slate-600 cursor-pointer"
              title="Mês anterior"
            >
              <ChevronLeft size={15} />
            </button>
            <div className="font-bold text-slate-800 select-none">
              {MONTHS_PT[viewMonth]} {viewYear}
            </div>
            <button
              type="button"
              onClick={handleNextMonth}
              className="p-1 rounded-lg hover:bg-slate-100 text-slate-600 cursor-pointer"
              title="Próximo mês"
            >
              <ChevronRight size={15} />
            </button>
          </div>

          {/* Dias da Semana */}
          <div className="grid grid-cols-7 gap-0.5 text-center mb-1">
            {WEEKDAYS_PT.map((wd, idx) => (
              <div key={`${wd}-${idx}`} className="text-[10px] font-bold text-slate-400 py-1">
                {wd}
              </div>
            ))}
          </div>

          {/* Grade de Dias */}
          <div className="grid grid-cols-7 gap-0.5">
            {calendarCells.map((day, idx) => {
              if (day === null) {
                return <div key={`empty-${idx}`} className="h-7" />;
              }
              const cellIso = `${String(viewYear).padStart(4, '0')}-${String(viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
              const isSelected = value === cellIso;
              const isToday = todayIso === cellIso;

              return (
                <button
                  key={cellIso}
                  type="button"
                  onClick={() => handleSelectDay(day)}
                  className={`h-7 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-blue-600 text-white font-bold shadow-2xs'
                      : isToday
                      ? 'bg-blue-50 text-blue-700 border border-blue-200 font-bold hover:bg-blue-100'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {day}
                </button>
              );
            })}
          </div>

          {/* Ações Rápidas */}
          <div className="flex items-center justify-between pt-2 mt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => {
                onChange('');
                setTextValue('');
                setIsInvalid(false);
                setIsOpen(false);
              }}
              className="text-[11px] font-semibold text-slate-500 hover:text-rose-600 px-2 py-1 rounded-md hover:bg-slate-50 cursor-pointer"
            >
              Limpar
            </button>
            <button
              type="button"
              onClick={() => {
                onChange(todayIso);
                setTextValue(isoToBrDate(todayIso));
                setIsInvalid(false);
                setIsOpen(false);
              }}
              className="text-[11px] font-bold text-blue-600 hover:text-blue-700 px-2 py-1 rounded-md hover:bg-blue-50 cursor-pointer"
            >
              Hoje
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

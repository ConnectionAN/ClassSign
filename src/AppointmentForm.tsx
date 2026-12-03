import {useEffect, useRef, useState, type FormEvent} from 'react';
import {appointmentRequest} from './client';
import type {Session} from './Schedule';

type Student = {id: string; name: string};
type Option = {id: string; duration: number};
type Props = {
  students: Student[];
  selectedDay?: string;
  session?: Session;
  onClose: () => void;
  onSaved: (session: Session) => void;
};

const today = () => new Date().toLocaleDateString('en-CA', {timeZone:'Asia/Taipei'});
const clockTime = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2,'0')}:${String(minute % 60).padStart(2,'0')}`;

export default function AppointmentForm({students, selectedDay, session, onClose, onSaved}: Props) {
  const [id] = useState(() => session?.id ?? crypto.randomUUID());
  const [day, setDay] = useState(() => [session?.day ?? selectedDay ?? '', today()].sort()[1]);
  const [student, setStudent] = useState(session?.student ?? '');
  const [clock, setClock] = useState(clockTime(session?.minute ?? 540));
  const [duration, setDuration] = useState(session?.duration ?? 60);
  const [note, setNote] = useState(session?.booking_note ?? '');
  const [options, setOptions] = useState<Option[]>([]);
  const [loadedDay, setLoadedDay] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);
  const fixedStudent = session?.student ?? (students.length === 1 ? students[0].id : undefined);
  const selected = options.find(option => option.id === student);

  useEffect(() => {
    if (!day || day < today()) return;
    let current = true;
    setError('');
    appointmentRequest({action:'options', day, student:fixedStudent}).then((result: Option[]) => {
      if (!current) return;
      if (!Array.isArray(result)) throw Error('無法讀取可預約學生');
      setOptions(result);
      setLoadedDay(day);
      if (fixedStudent && result.length && !session) {
        setStudent(fixedStudent);
        setDuration(result[0].duration);
      }
    }).catch(problem => {
      if (current) setError(problem instanceof Error ? problem.message : String(problem));
    });
    return () => {current = false;};
  }, [day, fixedStudent, session]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving.current || day !== loadedDay || !selected) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const [hour, minute] = clock.split(':').map(Number);
      const saved = await appointmentRequest({
        action:session ? 'reschedule' : 'book', session:id, student, day,
        minute:hour * 60 + minute, duration, note, version:session?.booking_version,
      });
      onSaved(saved);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  const title = session ? '預約改期' : '預約單堂課';
  const available = students.filter(person => options.some(option => option.id === person.id));
  return <div className="overlay"><section className="dialog" role="dialog" aria-modal="true" aria-label={title}>
    <div className="row"><h2>{title}</h2><button disabled={busy} onClick={onClose}>關閉</button></div>
    {error && <p role="alert" className="alert">{error}</p>}
    <form onSubmit={save}>
      <label>預約日期<input type="date" required min={today()} value={day} disabled={busy} onChange={event => {
        setLoadedDay('');
        setOptions([]);
        setDay(event.target.value);
      }}/></label>
      {fixedStudent
        ? <p>學生：{students.find(person => person.id === fixedStudent)?.name ?? '學生'}</p>
        : <label>學生<select value={selected ? student : ''} required disabled={busy || day !== loadedDay}
          onChange={event => {
            setStudent(event.target.value);
            const option = options.find(item => item.id === event.target.value);
            if (option) setDuration(option.duration);
          }}>
          <option value="">請選擇</option>
          {available.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
        </select></label>}
      {day && day === loadedDay && !available.length && <p role="status">此日期沒有適用「每次預約」的學生。請確認學生設定與生效日。</p>}
      <label>開始時間<input type="time" value={clock} required disabled={busy} onChange={event => setClock(event.target.value)}/></label>
      <label>課程長度（分鐘）<input type="number" min="1" max="1440" required value={duration} disabled={busy}
        onChange={event => setDuration(Number(event.target.value))}/></label>
      <label>預約備註<textarea maxLength={4000} rows={2} value={note} disabled={busy} onChange={event => setNote(event.target.value)}/></label>
      <button className="primary" disabled={busy || loadedDay !== day || !selected}>{busy ? '儲存中…' : '儲存預約'}</button>
    </form>
  </section></div>;
}

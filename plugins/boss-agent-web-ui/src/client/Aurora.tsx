import { useId } from 'react'
const paths: Record<string, string> = {
  edit: 'M16 4l4 4M4 20l5-1L21 7l-4-4L5 15z',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
  plane: 'M3 11 21 3l-7 18-3-8zM11 13 21 3',
  clip: 'M20 11 11 20a6 6 0 0 1-8-8l10-10a4 4 0 0 1 6 6l-10 10a2 2 0 0 1-3-3l9-9',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  stop: 'M6 6h12v12H6z',
  compare: 'M3 4h7v16H3z M14 4h7v16h-7z',
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  box: 'M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5',
  chat: 'M8 20l-5 2 1-6a9 9 0 119 5c-2 0-3 0-5-1z M8 10h8 M8 14h5',
  spark: 'M10 3Q10 12 1 13Q10 14 10 23Q11 14 19 13Q11 12 10 3Z M19 1v7 M15.5 4.5h7',
  down: 'M6 9l6 6 6-6',
  right: 'M9 6l6 6-6 6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  back: 'M20 12H4m6-6-6 6 6 6',
  up: 'M6 18 18 6 M6 6h12v12',
  fall: 'M6 6l12 12M6 18h12V6',
  send: 'M12 20V4M5 11l7-7 7 7',
  date: 'M3 6q0-1 2-1h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2zM3 10h18M8 3v4M16 3v4',
  bell: 'M4 17q2-2 2-7a6 6 0 0112 0q0 5 2 7zM10 20q2 3 4 0M12 2v2',
  search: 'M17 10a7 7 0 11-14 0 7 7 0 1114 0M15 15l6 6',
  close: 'M6 6l12 12M18 6 6 18',
  plus: 'M5 12h14 M12 5v14',
  layers: 'M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5',
  desktop: 'M3 4h18v13H3zM12 17v4 M8 21h8',
  tablet: 'M5 2h14v20H5zM11 19h2',
  phone: 'M6 2h12v20H6zM11 19h2',
  save: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  menu: 'M3 6h18M3 12h18M3 18h18',
  money: 'M3 6h18v13H3zM3 9h18M15 14h3',
  bag: 'M4 7h16l1 14H3zM8 9V6a4 4 0 018 0v3',
  people: 'M15 7a4 4 0 11-8 0 4 4 0 118 0M3 21v-2a7 6 0 0115 0v2M18 4q5 3 0 7M20 14q3 2 2 6',
  chart: 'M3 3v18h18M7 16l5-6 3 2 6-8',
  pie: 'M10 3a9 9 0 109 11h-9zM14 2v8h8a9 9 0 00-8-8z',
  doc: 'M5 2h9l5 5v15H5zM14 2v6h5M9 12h6M9 16h4',
  check: 'M4 12l5 5L20 6',
  filter: 'M3 7h6m4 0h8M3 17h11m4 0h3 M9 5h4v4H9z M14 15h4v4h-4z',
  clock: 'M21 12a9 9 0 11-18 0 9 9 0 1118 0M12 7v5l3 2',
  info: 'M21 12a9 9 0 11-18 0 9 9 0 1118 0M12 11v6M12 7v.5',
  copy: 'M9 8h11v13H9z M5 16H3V3h12v2',
  building: 'M4 21V3h11v18m0-13h5v13M2 21h20M8 7h3m-3 4h3m-3 4h3',
  folder: 'M3 5h7l2 3h9v12H3z',
  target: 'M19 10a8 8 0 11-5-5M12 12l9-9M17 3v4h4',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  reset: 'M4 4v6h6M4 10a8.5 8.5 0 118 11q-6 0-8-5',
}
export function Icon({ n, size = 18 }: { n: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[n]} />
    </svg>
  )
}
export function Mark() {
  return (
    <svg width="34" height="34" viewBox="0 0 36 36" fill="currentColor" aria-hidden="true">
      <path d="M4 6Q4 3 7 3H23C35 3 34 17 25 17H14L20 11H10L4 17Z" />
      <path d="M4 22L10 16V25H21L15 31H6Q4 31 4 29Z" />
      <path d="M23 19H28C35 19 33 32 24 32H17L23 26H27L28 24H18Z" />
    </svg>
  )
}

export function Orb({ size }: { size?: string | number }) {
  return (
    <div aria-hidden className="orb" style={{ width: size }}>
      <i />
    </div>
  )
}
export function Waves() {
  const id = useId().replaceAll(':', '')
  return (
    <svg className="waves" aria-hidden viewBox="0 0 700 240" preserveAspectRatio="none">
      <defs>
        <linearGradient id={id} x2="1" y2=".5">
          <stop stopColor="var(--pink)" />
          <stop offset=".53" stopColor="var(--lavender)" />
          <stop offset=".74" stopColor="var(--cyan)" />
          <stop offset="1" stopColor="var(--blue)" />
        </linearGradient>
      </defs>
      {[0, 1, 2].map((i) => (
        <path
          key={i}
          transform={'translate(' + -20 * i + ',' + 19 * i + ')'}
          fill={'url(#' + id + ')'}
          opacity=".52"
          d="M0 120C145 35 207 233 382 138S550 185 720 19V95C528 229 541 65 396 172S115 66 0 172Z"
        />
      ))}
    </svg>
  )
}
export function Brand() {
  return (
    <span className="logo">
      <Mark />
    </span>
  )
}
export function Tile({ n = 'chart', tone = 'azure' }: { n?: string; tone?: string }) {
  return (
    <span className={'tile ' + tone}>
      <Icon n={n} size={23} />
    </span>
  )
}

export function Filter({ value, change, hint }: { value: string; change: (s: string) => void; hint: string }) {
  return <label className="ai-search"><Icon n="search" /><input type="search" placeholder={hint}
    aria-label={hint} value={value} onChange={e => change(e.target.value)} /></label>
}

export function Network() {
  return <div className="p-network" aria-hidden>
    <span /><span /><span /><Brand /><Tile n="building" />
    <Tile n="layers" tone="amethyst" /><Tile n="chart" tone="jade" />
  </div>
}

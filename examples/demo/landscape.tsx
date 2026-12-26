import React from 'react';

export function Landscape({ colors }: { colors: string[] }) {
  const [light, sky, ridge, rock, ink] = colors;
  return (
    <svg className="landscape" viewBox="0 0 1200 360" preserveAspectRatio="xMidYMid slice"
         role="img" aria-label="A sun setting between coastal cliffs" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor={ridge} />
          <stop offset=".78" stopColor={sky} />
          <stop offset="1" stopColor={light} />
        </linearGradient>
        <linearGradient id="water" x2="0" y2="1">
          <stop stopColor={sky} />
          <stop offset="1" stopColor={ridge} />
        </linearGradient>
        <filter id="grain">
          <feTurbulence type="fractalNoise" baseFrequency=".62" numOctaves="3" stitchTiles="stitch" />
        </filter>
        <path id="gull" d="M0 0Q8 -1 13 4Q18 -3 28 -4Q18 0 14 8Q8 2 0 0Z" />
        <path id="fir" d="M0 0L-5 19L-2 18L-9 32L-5 31L-13 47L-6 44L-16 62L-3 59V70H3V59L16 62L7 44L13 47L6 31L9 32L3 18L5 19Z" />
      </defs>
      <path fill="url(#sky)" d="M0 0H1200V224H0Z" />
      <circle cx="662" cy="151" r="82" fill={light} />
      <g fill={light} opacity=".64">
        <path d="M50 103L205 96L269 98L427 93L348 101ZM832 67L964 60L1001 62L1160 60L1045 65Z" />
        <path d="M365 145L512 136L554 137L641 135L492 144ZM715 167L881 158L968 161L769 168Z" />
      </g>
      <path fill={ridge} d="M0 80L189 148L318 134L394 161L475 175L526 193L617 211L716 207L770 190L836 179L932 143L960 144L1001 124L1200 103V229H0Z" />
      <path fill="url(#water)" d="M0 218H1200V360H0Z" />
      <g fill={light}>
        {Array.from({ length: 24 }, (_, i) => (
          <ellipse key={i} cx={662 + Math.sin(i * 7) * 27} cy={220 + i * 5.8}
                   rx={7 + (24 - i) * (1.8 + Math.cos(i * 5))} ry={1.9 - i / 24} />
        ))}
      </g>
      <path fill={rock} d="M0 80L95 90L201 140L246 138L341 181L428 197L463 215L532 229L250 234L461 241L185 244H0ZM1200 94L1024 149L986 173L916 189L880 206L814 221L780 226L1050 229L849 233L1200 235Z" />
      <g fill={ink}>
        <use href="#gull" transform="translate(495 75) rotate(-10)" />
        <use href="#gull" transform="translate(534 56) scale(.68)" />
        <use href="#gull" transform="translate(543 93) scale(.52)" />
        <path d="M0 108L75 158L116 164L221 219L257 223L308 246L391 262L248 266L313 272L30 275L0 290ZM1200 120L1105 158L1048 217L996 235L970 267L888 279L847 298L741 315L847 320L795 335L704 343L641 360H1200Z" />
        {Array.from({ length: 65 }, (_, i) => {
          const scale = .26 + Math.sin(i * 7.23 + i * i * .35) ** 2 * .78;
          const x = 920 + i * 4.5;
          return <use key={i} href="#fir" transform={`translate(${x} ${302 - (x - 920) * .58 - 53 * scale}) scale(${scale})`} />;
        })}
        <path d="M0 222L126 254L160 284L237 294L269 312L417 330L456 348L527 360H0Z" />
      </g>
      <path filter="url(#grain)" opacity=".25" style={{ mixBlendMode: 'multiply' }} d="M0 0H1200V360H0Z" />
    </svg>
  );
}

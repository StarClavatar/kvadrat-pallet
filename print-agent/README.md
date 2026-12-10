# Print Agent (node-cups)

Простой HTTP-сервис на машине с CUPS. PWA шлёт сырой TSPL, агент печатает через `lp`.

```bash
cd print-agent
npm install
npm run dev
# → http://0.0.0.0:3131
```

## API

| Метод | Путь | Что делает |
|-------|------|------------|
| `GET` | `/health?printer=TSC_TE310` | принтер есть в `lpstat`? |
| `POST` | `/print` | тело = raw TSPL, заголовок `X-Printer-Name` |

## В PWA

Поле CUPS / agent URL: `http://ts4:3131`  
(агент должен крутиться **на ts4**, где виден принтер в `lpstat -p`)

## Env

- `PORT` — порт (по умолчанию `3131`)
- `PRINTER` — имя принтера по умолчанию (`TSC_TE310`)

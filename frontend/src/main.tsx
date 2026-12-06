import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

function Foundation() {
  const [message, setMessage] = useState("Проверяем подключение…");

    useEffect(() => {
    const controller = new AbortController();
    async function check() {
      try {
        const response = await fetch("/api/v1/health", { signal: controller.signal });
        if (!response.ok || (await response.json()).status !== "ready") throw new Error();
        setMessage("API и база данных доступны.");
      } catch {
        if (!controller.signal.aborted) setMessage("Нет связи с API или базой данных.");
      }
    }
    void check();
    return () => controller.abort();
  }, []);
  return <><h1>Заявки на транспортировку грузов</h1><h2>Состояние системы</h2><p role="status">{message}</p></>;
}

createRoot(document.getElementById("root")!).render(<Foundation />);

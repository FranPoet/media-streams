const http = require("http");
const WebSocket = require("ws");
const axios = require("axios");

const PORT = process.env.PORT || 3000;
// Klucz OpenAI NIE jest w tym pliku (GitHub go unieważnia). Serwer bierze go z aintigo.pl.
const VOICE_KEY_URL = "https://aintigo.pl/voice_openai_key.php";
const VOICE_SECRET = "aintigo-voice-7f3c9a2e1b84d6c0";
let cachedOpenAIKey = "";

async function getOpenAIKey() {
  if (cachedOpenAIKey) return cachedOpenAIKey;
  const { data } = await axios.get(VOICE_KEY_URL, {
    headers: { "X-Aintigo-Voice": VOICE_SECRET },
    timeout: 15000,
  });
  if (!data || data.status !== "ok" || !data.api_key) {
    throw new Error(data?.message || "openai key refused");
  }
  cachedOpenAIKey = data.api_key;
  return cachedOpenAIKey;
}

// Realtime czyta cyfry po angielsku, jeśli zostaną w tekście. Wymuszamy polskie słowa.
const POLISH_NUMBERS =
  "WYMOWA LICZB: w głosie zero cyfr i zero angielskich liczebników. " +
  "Godziny, daty, ceny i liczby osób mów słowami po polsku " +
  "(14:30 = czternasta trzydzieści, 120 zł = sto dwadzieścia złotych, 4 osoby = cztery osoby). " +
  "Telefon i kod SMS: każda cyfra osobno — zero, jeden, dwa, trzy, cztery, pięć, sześć, siedem, osiem, dziewięć — grupy po trzy. ";

const CALL_LIMIT_MS = 10 * 60 * 1000;

function warsawParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "long",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), min: get("minute"), weekday: get("weekday") };
}

function warsawNowLabel() {
  const n = warsawParts();
  return `${n.weekday}, ${n.y}-${n.m}-${n.d}, godzina ${n.h}:${n.min}`;
}

function isPastSlot(dateStr, timeStr) {
  const raw = `${dateStr || ""} ${timeStr || ""}`.trim();
  const m = raw.match(/(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return false;
  const slot = `${m[1]}${m[2]}${m[3]}${String(m[4] || "00").padStart(2, "0")}${m[5] || "00"}`;
  const n = warsawParts();
  const now = `${n.y}${n.m}${n.d}${n.h}${n.min}`;
  return slot < now;
}

const toolEndCall = {
  type: "function",
  name: "end_call",
  description:
    "Rozłącza rozmowę. Wywołaj DOPIERO po wypowiedzeniu pożegnania i dopiero gdy klient powiedział, że nie potrzebuje nic więcej, albo gdy minął limit 10 minut.",
  parameters: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        enum: ["booking", "info", "timeout"],
        description: "booking po rezerwacji, info po informacji lub zgłoszeniu, timeout po 10 minutach",
      },
    },
    required: ["reason"],
  },
};

const toolsLeads = [
  {
    type: "function",
    name: "save_service_request",
    description:
      "Zapisuje zgłoszenie. consent=true tylko gdy klient wyraźnie zgodził się na oddzwonienie. Numer podawaj tylko przy zgodzie.",
    parameters: {
      type: "object",
      properties: {
        request_text: { type: "string", description: "Co trzeba zrobić." },
        deadline: { type: "string", description: "Na kiedy albo do kiedy." },
        client_name: { type: "string" },
        details: { type: "string", description: "Marka auta, adres, metraż i inne doprecyzowanie." },
        consent: { type: "boolean" },
        callback_phone: { type: "string", description: "Inny numer podany przez klienta. Puste = numer, z którego dzwoni." },
      },
      required: ["request_text", "deadline", "consent"],
    },
  },
  toolEndCall,
];

function withEndCall(tools) {
  if (tools.some((t) => t.name === "end_call")) return tools;
  return [...tools, toolEndCall];
}

async function saveServiceRequest(assistantPhone, callerPhone, args, callSid) {
  const consent = args.consent === true || args.consent === "true" || args.consent === 1;
  try {
    const response = await axios.post("https://aintigo.pl/lead_api.php", {
      phone: assistantPhone,
      client_phone: consent ? callerPhone : "",
      callback_phone: consent ? (args.callback_phone || "") : "",
      client_name: args.client_name || "",
      request_text: args.request_text || "",
      deadline: args.deadline || "",
      details: args.details || "",
      consent,
      call_sid: callSid || "",
    });
    return response.data;
  } catch (error) {
    console.error("[Lead]", error.message);
    return { status: "error", message: "Nie udało się zapisać zgłoszenia." };
  }
}

async function hangupTwilioCall(callSid) {
  if (!callSid) return;
  try {
    await axios.post(
      "https://aintigo.pl/hangup_call.php",
      { call_sid: callSid },
      {
        headers: { "Content-Type": "application/json", "X-Aintigo-Voice": VOICE_SECRET },
        timeout: 8000,
      }
    );
  } catch (error) {
    console.error("[Hangup]", error.message);
  }
}

function saveCallToDb(callSid, status, extraData = {}) {
  if (!callSid) return;
  const url = 'https://aintigo.pl/update_stats.php'; 
  const payload = { call_sid: callSid, status: status, ...extraData };
  axios.post(url, payload).catch(err => {});
}

// === FUNKCJA REZERWACJI ===
async function makeBooking(assistantPhone, clientPhone, clientName, serviceName, employeeName, dateTime) {
    console.log(`[Booking] ${clientName} do ${employeeName || 'Kogokolwiek'} na ${serviceName} @ ${dateTime}`);
    try {
        const response = await axios.post('https://aintigo.pl/booking_api.php', {
            phone: assistantPhone,         
            client_phone: clientPhone,      
            title: clientName,              
            service_name: serviceName,      
            employee_name: employeeName, // Nowe pole!
            note: `Usługa: ${serviceName}, Specjalista: ${employeeName || 'Dowolny'}`,
            datetime: dateTime
        });
        console.log("[Booking] Response:", response.data);
        return response.data;
    } catch (error) {
        console.error("[Booking] API Error:", error.message);
        return { status: "error", message: "Błąd bazy danych." };
    }
}

// === WYSYŁKA SMS ===
async function sendSmsViaPhp(phoneNumber, message) {
    try {
        await axios.post('https://aintigo.pl/send_sms.php', {
            phone: phoneNumber,
            message: message
        });
        return true;
    } catch (error) {
        console.error("SMS Error:", error.message);
        return false;
    }
}

// === NARZĘDZIA KALENDARZ (wizyty) ===
const toolsCalendar = [
  { type: "function", name: "send_verification_sms", description: "KROK 1. Wysyła kod SMS.", parameters: { type: "object", properties: {} } },
  { type: "function", name: "check_verification_code", description: "KROK 2. Sprawdza kod.", parameters: { type: "object", properties: { code: { type: "string", description: "Kod od klienta." } }, required: ["code"] } },
  { type: "function", name: "book_appointment", description: "FINALIZACJA. Zapisuje wizytę. Użyj PO weryfikacji SMS.", parameters: { type: "object", properties: { datetime: { type: "string", description: "ISO: YYYY-MM-DD HH:mm:ss" }, client_name: { type: "string" }, service_name: { type: "string" }, employee_name: { type: "string", description: "Imię specjalisty lub 'anyone'." } }, required: ["datetime", "client_name", "service_name", "employee_name"] } }
];

// === NARZĘDZIA RESTAURACJA (stoliki) — z weryfikacją SMS przed rezerwacją ===
const toolsRestaurant = [
  { type: "function", name: "send_verification_sms", description: "KROK 1. Wysyła kod weryfikacyjny SMS przed rezerwacją stolika.", parameters: { type: "object", properties: {} } },
  { type: "function", name: "check_verification_code", description: "KROK 2. Sprawdza kod podany przez klienta.", parameters: { type: "object", properties: { code: { type: "string", description: "Kod od klienta." } }, required: ["code"] } },
  { type: "function", name: "book_restaurant_table", description: "FINALIZACJA. Rezerwacja stolika. Użyj PO weryfikacji kodu SMS. Parametry: table_number (z listy), date, time, client_name.", parameters: { type: "object", properties: { table_number: { type: "integer", description: "Numer stolika z listy (1 = pierwszy stolik)." }, date: { type: "string", description: "Data YYYY-MM-DD" }, time: { type: "string", description: "Godzina np. 18:00" }, client_name: { type: "string", description: "Imię i nazwisko klienta." } }, required: ["table_number", "date", "time", "client_name"] } }
];

// === NARZĘDZIA GLOBALNE (wizyty + stoliki + booking_phone) ===
const toolsGlobal = [
  { type: "function", name: "send_verification_sms", description: "Wysyła kod SMS. Użyj przed rezerwacją.", parameters: { type: "object", properties: {} } },
  { type: "function", name: "check_verification_code", description: "Sprawdza kod od klienta.", parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } },
  { type: "function", name: "book_appointment", description: "Rezerwacja wizyty w salonie. OBOWIĄZKOWO podaj booking_phone = numer rezerwacji wybranego salonu (z listy w kontekście).", parameters: { type: "object", properties: { booking_phone: { type: "string", description: "Numer rezerwacji salonu (z listy SALON... Numer rezerwacji: X)." }, datetime: { type: "string" }, client_name: { type: "string" }, service_name: { type: "string" }, employee_name: { type: "string" } }, required: ["booking_phone", "datetime", "client_name", "service_name", "employee_name"] } },
  { type: "function", name: "book_restaurant_table", description: "Rezerwacja stolika. OBOWIĄZKOWO podaj booking_phone = numer rezerwacji wybranej restauracji (z listy w kontekście).", parameters: { type: "object", properties: { booking_phone: { type: "string", description: "Numer rezerwacji restauracji (z listy RESTAURACJA... Numer rezerwacji: X)." }, table_number: { type: "integer" }, date: { type: "string" }, time: { type: "string" }, client_name: { type: "string" } }, required: ["booking_phone", "table_number", "date", "time", "client_name"] } }
];

async function bookRestaurantTable(assistantPhone, clientPhone, tableNumber, date, time, clientName) {
    try {
        const response = await axios.post("https://aintigo.pl/restaurant_booking_ai.php", {
            phone: assistantPhone,
            client_phone: clientPhone,
            client_name: clientName,
            table_number: tableNumber,
            date: date,
            time: time
        });
        return response.data;
    } catch (err) {
        console.error("[Restaurant Booking] Error:", err.message);
        return { status: "error", message: "Błąd rezerwacji stolika." };
    }
}

const server = http.createServer((req, res) => {
  if (req.url === "/voice") {
    res.writeHead(200, { "Content-Type": "text/xml" });
    res.end(`<Response><Connect><Stream url="wss://${req.headers.host}/media" /></Connect></Response>`);
  } else {
    res.writeHead(200).end("Server Ready");
  }
});

const wss = new WebSocket.Server({ server, path: "/media" });

wss.on("connection", (twilioWs) => {
  console.log("[Twilio] Connected");

  let streamSid = null;
  let currentCallSid = null;
  let callParams = null;
  let openaiWs = null;
  let responseActive = false;
  let rodoLocked = true;
  let rodoAudioBytes = 0;
  let rodoAudioStartedAt = 0;
  let rodoRetries = 0;
  let rodoUnlockTimer = null;
  let callerTalking = false;
  let noiseTimer = null;
  let verificationCode = null;
  let smsSentCount = 0;
  const SMS_LIMIT = 2;
  let isVerified = false;
  let responseAudioBytes = 0;
  let pendingHangup = false;
  let hangupArmed = false;
  let hungUp = false;
  let callLimitTimer = null;
  let callLimitFallback = null;

  const armHangup = () => {
    if (hangupArmed || hungUp) return;
    hangupArmed = true;
    const wait = Math.max(3500, Math.ceil((responseAudioBytes / 8000) * 1000) + 900);
    setTimeout(async () => {
      if (hungUp) return;
      hungUp = true;
      await hangupTwilioCall(currentCallSid);
      try { twilioWs.close(); } catch (e) {}
    }, wait);
  }; 

  let onOpenAIMessage = async () => {};
  const attachOpenAI = (key) => {
    openaiWs = new WebSocket(
      "wss://api.openai.com/v1/realtime?model=gpt-realtime",
      { headers: { Authorization: `Bearer ${key}` } }
    );
    openaiWs.on("error", (err) => console.error("[OpenAI]", err.message));
    openaiWs.on("open", () => {
      if (callParams) startSession();
    });
    openaiWs.on("message", (msg) => onOpenAIMessage(msg));
  };

  const startSession = () => {
    if (!openaiWs || openaiWs.readyState !== WebSocket.OPEN) return;
    if (!callParams) return;

    const voice = (callParams.voice || "alloy").trim() || "alloy";
    const clockRule =
      `TERAZ (Europe/Warsaw): ${warsawNowLabel()}. ` +
      "Nie zapisuj rezerwacji wcześniejszej niż ten moment. " +
      "Po udanej rezerwacji albo po udzieleniu informacji zapytaj: „Czy mogę jeszcze w czymś pomóc?”. " +
      "Gdy klient powie, że nie: po rezerwacji powiedz „Dziękuję, do widzenia.” i wywołaj end_call; w pozostałych przypadkach powiedz „Do widzenia.” i wywołaj end_call. " +
      "Rozmowa kończy się też po 10 minutach.\n\n";
    const sessionConfig = {
      type: "realtime",
      instructions: clockRule + POLISH_NUMBERS + "\n\n" + (callParams.prompt || ""),
      output_modalities: ["audio"],
      audio: {
        input: {
          format: { type: "audio/pcmu" },
          turn_detection: null,
        },
        output: {
          format: { type: "audio/pcmu" },
          voice,
        },
      },
    };

    if (callParams.allowLeads == "1") {
        sessionConfig.tools = toolsLeads;
    } else if (callParams.allowBooking == "1") {
        if (callParams.isGlobal === "1") sessionConfig.tools = withEndCall(toolsGlobal);
        else sessionConfig.tools = withEndCall(callParams.bookingType === "restaurant" ? toolsRestaurant : toolsCalendar);
    } else {
        sessionConfig.tools = [toolEndCall];
    }
    sessionConfig.tool_choice = "auto";

    openaiWs.send(JSON.stringify({ type: "session.update", session: sessionConfig }));
    sendRodoGreeting();
  };

  const sendRodoGreeting = () => {
    if (!openaiWs || openaiWs.readyState !== WebSocket.OPEN || !callParams) return;
    const greetingText = String(callParams.greeting || "Dzień dobry.").replace(/[`$]/g, "");
    openaiWs.send(JSON.stringify({
      type: "response.create",
      response: {
        output_modalities: ["audio"],
        instructions: `Powiedz w całości, jednym ciągiem, bez skracania i bez reagowania na głos klienta: „${greetingText}” Nic nie pomijaj.`,
      },
    }));
  };

  const unlockRodo = () => {
    if (!rodoLocked) return;
    rodoLocked = false;
    if (rodoUnlockTimer) {
      clearTimeout(rodoUnlockTimer);
      rodoUnlockTimer = null;
    }
    if (!openaiWs || openaiWs.readyState !== WebSocket.OPEN) return;
    openaiWs.send(JSON.stringify({
      type: "session.update",
      session: {
        type: "realtime",
        audio: {
          input: {
                      turn_detection: {
              type: "server_vad",
              threshold: 0.92,
              prefix_padding_ms: 500,
              silence_duration_ms: 900,
              interrupt_response: true,
            },
          },
        },
      },
    }));
    console.log("[RODO] odblokowano przerywanie");
  };

  const finishRodoAfterPlayback = () => {
    const elapsed = rodoAudioStartedAt ? Date.now() - rodoAudioStartedAt : 0;
    const durationMs = Math.ceil((rodoAudioBytes / 8000) * 1000);
    const waitMs = Math.max(800, durationMs - elapsed + 700);
    if (rodoUnlockTimer) clearTimeout(rodoUnlockTimer);
    rodoUnlockTimer = setTimeout(unlockRodo, waitMs);
    console.log("[RODO] koniec generowania, czekam na dogranie", waitMs, "ms");
  };

  twilioWs.on("message", (msg) => {
    try {
      const data = JSON.parse(msg);
      switch (data.event) {
        case "start":
          streamSid = data.start.streamSid;
          const custom = data.start.customParameters;
          if (custom) {
            callParams = {
                prompt: custom.prompt,
                voice: custom.voice,
                greeting: custom.greeting,
                callSid: custom.callSid,
                assistantPhone: custom.assistantPhone || custom.toNumber,
                allowBooking: custom.allowBooking,
                bookingType: custom.bookingType || "calendar",
                isGlobal: custom.isGlobal || "0",
                from: custom.fromNumber,
                to: custom.toNumber,
                allowLeads: custom.allowLeads || "0",
            };
            currentCallSid = custom.callSid;
            if (!callLimitTimer) {
              callLimitTimer = setTimeout(() => {
                if (!openaiWs || openaiWs.readyState !== WebSocket.OPEN || hungUp) return;
                openaiWs.send(JSON.stringify({
                  type: "response.create",
                  response: {
                    output_modalities: ["audio"],
                    instructions: "Minęło 10 minut. Powiedz tylko: „Do widzenia.” i wywołaj end_call z reason=timeout. Nie zadawaj pytań.",
                  },
                }));
                callLimitFallback = setTimeout(() => armHangup(), 20000);
              }, CALL_LIMIT_MS);
            }
            if (openaiWs?.readyState === WebSocket.OPEN) startSession();
            
            saveCallToDb(currentCallSid, "started", { 
                from_number: callParams.from, 
                to_number: callParams.to,
                phone_number: callParams.from 
            });
          }
          break;
        case "media":
          if (rodoLocked) break;
          if (openaiWs?.readyState === WebSocket.OPEN) {
            openaiWs.send(JSON.stringify({ type: "input_audio_buffer.append", audio: data.media.payload }));
          }
          break;
        case "stop":
          saveCallToDb(currentCallSid, "completed");
          if (openaiWs?.readyState === WebSocket.OPEN) openaiWs.close();
          break;
      }
    } catch (e) { }
  });

  onOpenAIMessage = async (msg) => {
    try {
      const data = JSON.parse(msg);

      if (data.type === "response.created") {
          responseActive = true;
          responseAudioBytes = 0;
      }
      if (data.type === "response.done" || data.type === "response.cancelled") {
          responseActive = false;
          if (pendingHangup) armHangup();
          if (rodoLocked) {
            const tooShort = rodoAudioBytes < 8000;
            if ((data.type === "response.cancelled" || tooShort) && rodoRetries < 2) {
              rodoRetries += 1;
              rodoAudioBytes = 0;
              rodoAudioStartedAt = 0;
              sendRodoGreeting();
            } else if (data.type === "response.done") {
              finishRodoAfterPlayback();
            }
          }
      }

      if (data.type === "input_audio_buffer.speech_stopped") {
          callerTalking = false;
          if (noiseTimer) {
            clearTimeout(noiseTimer);
            noiseTimer = null;
          }
      }

      if (data.type === "input_audio_buffer.speech_started" && !rodoLocked) {
          callerTalking = true;
          if (noiseTimer) clearTimeout(noiseTimer);
          noiseTimer = setTimeout(() => {
            noiseTimer = null;
            if (!callerTalking || rodoLocked) return;
            if (streamSid) twilioWs.send(JSON.stringify({ event: "clear", streamSid: streamSid }));
            if (responseActive && openaiWs?.readyState === WebSocket.OPEN) {
              responseActive = false;
              openaiWs.send(JSON.stringify({ type: "response.cancel" }));
            }
          }, 900);
      }

      if (data.type === "error" && data.error?.code !== "response_cancel_not_active") {
        console.error("[OpenAI error]", JSON.stringify(data.error || data));
      }

      if ((data.type === "response.output_audio.delta" || data.type === "response.audio.delta") && streamSid) {
        if (data.delta) {
          const bytes = Buffer.from(data.delta, "base64").length;
          responseAudioBytes += bytes;
          if (rodoLocked) {
            if (!rodoAudioStartedAt) rodoAudioStartedAt = Date.now();
            rodoAudioBytes += bytes;
          }
        }
        twilioWs.send(JSON.stringify({ event: "media", streamSid: streamSid, media: { payload: data.delta } }));
      }

      if (data.type === "response.function_call_arguments.done") {
          console.log("[Tool] Executing:", data.name);
          let result = { status: "error", message: "Unknown error" };

          if (data.name === "send_verification_sms") {
              if (smsSentCount >= SMS_LIMIT) {
                  result = { status: "error", message: "Limit SMS wyczerpany." };
              } else {
                  const code = Math.floor(1000 + Math.random() * 9000).toString();
                  verificationCode = code; 
                  smsSentCount++;
                  const message = `Twój kod: ${code}`;
                  sendSmsViaPhp(callParams.from, message);
                  result = { status: "success", message: "Kod SMS wysłany." };
              }
          }

          else if (data.name === "check_verification_code") {
              const args = JSON.parse(data.arguments);
              const userCode = args.code ? args.code.replace(/[^0-9]/g, "") : "";
              if (verificationCode && userCode === verificationCode) {
                  isVerified = true;
                  result = { status: "success", message: "Kod poprawny." };
              } else {
                  result = { status: "error", message: "Kod nieprawidłowy." };
              }
          }

          else if (data.name === "book_restaurant_table") {
              if (!isVerified) {
                  result = { status: "error", message: "BLOKADA: Najpierw wyślij kod SMS (send_verification_sms), poczekaj na kod od klienta i zweryfikuj (check_verification_code)." };
              } else {
                  const args = JSON.parse(data.arguments);
                  const phoneForBooking = (args.booking_phone && String(args.booking_phone).trim()) ? String(args.booking_phone).trim() : callParams.assistantPhone;
                  const tableNum = parseInt(args.table_number, 10) || 1;
                  const dateStr = (args.date || "").trim();
                  const timeStr = (args.time || "").trim().replace(/\s*$/, "").match(/^\d{1,2}:\d{2}/) ? args.time.trim() : (args.time || "12:00");
                  if (isPastSlot(dateStr, timeStr)) {
                      result = { status: "error", message: `Termin jest w przeszłości. Teraz jest ${warsawNowLabel()}. Poproś o późniejszą datę i godzinę.` };
                  } else {
                      result = await bookRestaurantTable(phoneForBooking, callParams.from, tableNum, dateStr, timeStr, (args.client_name || "").trim());
                      if (result && result.status === "success") {
                          result.message = "Stolik zarezerwowany. Potwierdź termin i zapytaj, czy możesz jeszcze w czymś pomóc. Gdy klient powie, że nie, powiedz: Dziękuję, do widzenia. Potem wywołaj end_call.";
                      }
                  }
              }
          }
          else if (data.name === "book_appointment") {
              if (!isVerified) {
                   result = { status: "error", message: "BLOKADA: Zweryfikuj najpierw kod SMS." };
              } else {
                   const args = JSON.parse(data.arguments);
                   const phoneForBooking = (args.booking_phone && String(args.booking_phone).trim()) ? String(args.booking_phone).trim() : callParams.assistantPhone;
                   if (isPastSlot(args.datetime, "")) {
                       result = { status: "error", message: `Termin jest w przeszłości. Teraz jest ${warsawNowLabel()}. Poproś o późniejszą datę i godzinę.` };
                   } else {
                       result = await makeBooking(
                           phoneForBooking,
                           callParams.from,
                           args.client_name,
                           args.service_name,
                           args.employee_name,
                           args.datetime
                       );
                   }
                   if (result.status === "success" && result.payment_url) {
                       const smsPayment = "Dziekujemy za rezerwacje. Link do platnosci (przedplata): " + result.payment_url + " Po oplaceniu rezerwacja bedzie aktywna.";
                       sendSmsViaPhp(callParams.from, smsPayment);
                       result.message = "Rezerwacja zapisana. Wyslano link do platnosci SMS. Po oplaceniu rezerwacja bedzie aktywna. Zapytaj, czy możesz jeszcze w czymś pomóc. Nie żegnaj się, dopóki klient nie powie, że nie.";
                   } else if (result.status === "success") {
                       result.message = "Rezerwacja zapisana. Potwierdź termin i zapytaj, czy możesz jeszcze w czymś pomóc. Gdy klient powie, że nie, powiedz: Dziękuję, do widzenia. Potem wywołaj end_call.";
                   }
              }
          }
          else if (data.name === "save_service_request") {
              const args = JSON.parse(data.arguments || "{}");
              result = await saveServiceRequest(callParams.assistantPhone, callParams.from, args, currentCallSid);
              if (result.status === "success") {
                  result.message = (result.message || "Zgłoszenie zapisane.") + " Potem zapytaj: Czy mogę jeszcze w czymś pomóc? Gdy klient powie nie, powiedz Do widzenia i wywołaj end_call.";
              }
          }
          else if (data.name === "end_call") {
              pendingHangup = true;
              result = { status: "success", message: "Rozmowa zostanie zakończona. Nic już nie mów." };
          }

          const toolOutput = {
              type: "conversation.item.create",
              item: { type: "function_call_output", call_id: data.call_id, output: JSON.stringify(result) }
          };
          openaiWs.send(JSON.stringify(toolOutput));
          if (data.name !== "end_call") {
              const followup = result.status === "error" && /przeszło/i.test(result.message || "")
                ? `Termin jest w przeszłości. Teraz jest ${warsawNowLabel()}. Powiedz to i poproś o późniejszy termin. Nie zapisuj tej rezerwacji.`
                : "";
              openaiWs.send(JSON.stringify(followup
                ? { type: "response.create", response: { output_modalities: ["audio"], instructions: followup } }
                : { type: "response.create" }));
          } else {
              setTimeout(() => { if (pendingHangup) armHangup(); }, 15000);
          }
      }

    } catch (e) { }
  };

  getOpenAIKey()
    .then(attachOpenAI)
    .catch((err) => console.error("[OpenAI] key", err.message));

  twilioWs.on("close", () => {
    if (callLimitTimer) clearTimeout(callLimitTimer);
    if (callLimitFallback) clearTimeout(callLimitFallback);
    if (openaiWs?.readyState === WebSocket.OPEN) openaiWs.close();
  });
});

server.listen(PORT, () => console.log(`Listening on ${PORT}`));

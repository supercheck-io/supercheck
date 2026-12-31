/**
 * System-generated status page messages.
 *
 * These are written into incident and update rows when the platform creates
 * them, so they use the status page's configured language at creation time.
 * Existing rows are never rewritten when the language changes.
 */

import { getTranslations, type SupportedLanguage } from "./status-page-translations";

export type StatusPageSystemMessages = {
  autoOutageTitle: string;
  autoOutageBody: string;
  recoveryBody: string;
  maintenanceStartBody: string;
  maintenanceEndBody: string;
  maintenanceReminderBody: string;
  maintenanceCancelledBody: string;
  incidentCreatedBody: string;
  componentRemovedBody: string;
};

const SYSTEM_MESSAGES: Record<SupportedLanguage, StatusPageSystemMessages> = {
  en: {
    autoOutageTitle: "{component} is experiencing an outage",
    autoOutageBody: "Monitoring detected an availability issue.",
    recoveryBody: "Monitoring confirms that service has recovered.",
    maintenanceStartBody: "Scheduled maintenance is in progress.",
    maintenanceEndBody: "Scheduled maintenance completed.",
    maintenanceReminderBody: "Reminder: scheduled maintenance starts {time}.",
    maintenanceCancelledBody: "This maintenance was cancelled.",
    incidentCreatedBody: "Incident created: {name}",
    componentRemovedBody: "This component was removed from the status page.",
  },
  ar: {
    autoOutageTitle: "{component} يواجه انقطاعًا في الخدمة",
    autoOutageBody: "اكتشف المراقبة مشكلة في التوفر.",
    recoveryBody: "تؤكد المراقبة أن الخدمة قد تعافت.",
    maintenanceStartBody: "الصيانة المجدولة قيد التنفيذ.",
    maintenanceEndBody: "اكتملت الصيانة المجدولة.",
    maintenanceReminderBody: "تذكير: تبدأ الصيانة المجدولة {time}.",
    maintenanceCancelledBody: "أُلغيت هذه الصيانة.",
    incidentCreatedBody: "تم إنشاء الحادث: {name}",
    componentRemovedBody: "تمت إزالة هذا المكوّن من صفحة الحالة.",
  },
  cs: {
    autoOutageTitle: "{component} má výpadek",
    autoOutageBody: "Monitorování zjistilo problém s dostupností.",
    recoveryBody: "Monitorování potvrzuje, že služba je obnovena.",
    maintenanceStartBody: "Probíhá plánovaná údržba.",
    maintenanceEndBody: "Plánovaná údržba byla dokončena.",
    maintenanceReminderBody: "Připomenutí: plánovaná údržba začíná {time}.",
    maintenanceCancelledBody: "Tato údržba byla zrušena.",
    incidentCreatedBody: "Incident vytvořen: {name}",
    componentRemovedBody: "Tato komponenta byla odebrána ze stavové stránky.",
  },
  da: {
    autoOutageTitle: "{component} oplever et nedbrud",
    autoOutageBody: "Overvågningen har registreret et tilgængelighedsproblem.",
    recoveryBody: "Overvågningen bekræfter, at tjenesten er genoprettet.",
    maintenanceStartBody: "Planlagt vedligeholdelse er i gang.",
    maintenanceEndBody: "Planlagt vedligeholdelse er afsluttet.",
    maintenanceReminderBody: "Påmindelse: planlagt vedligeholdelse begynder {time}.",
    maintenanceCancelledBody: "Denne vedligeholdelse er annulleret.",
    incidentCreatedBody: "Hændelse oprettet: {name}",
    componentRemovedBody: "Denne komponent er fjernet fra statussiden.",
  },
  de: {
    autoOutageTitle: "{component} hat eine Störung",
    autoOutageBody: "Die Überwachung hat ein Verfügbarkeitsproblem festgestellt.",
    recoveryBody: "Die Überwachung bestätigt, dass der Dienst wiederhergestellt ist.",
    maintenanceStartBody: "Die geplante Wartung läuft.",
    maintenanceEndBody: "Die geplante Wartung ist abgeschlossen.",
    maintenanceReminderBody: "Erinnerung: Die geplante Wartung beginnt {time}.",
    maintenanceCancelledBody: "Diese Wartung wurde abgesagt.",
    incidentCreatedBody: "Vorfall erstellt: {name}",
    componentRemovedBody: "Diese Komponente wurde von der Statusseite entfernt.",
  },
  es: {
    autoOutageTitle: "{component} está experimentando una interrupción",
    autoOutageBody: "La monitorización detectó un problema de disponibilidad.",
    recoveryBody: "La monitorización confirma que el servicio se ha recuperado.",
    maintenanceStartBody: "El mantenimiento programado está en curso.",
    maintenanceEndBody: "El mantenimiento programado ha finalizado.",
    maintenanceReminderBody: "Recordatorio: el mantenimiento programado comienza {time}.",
    maintenanceCancelledBody: "Este mantenimiento se ha cancelado.",
    incidentCreatedBody: "Incidente creado: {name}",
    componentRemovedBody: "Este componente se ha eliminado de la página de estado.",
  },
  fi: {
    autoOutageTitle: "{component}-palvelussa on käyttökatko",
    autoOutageBody: "Valvonta havaitsi saatavuusongelman.",
    recoveryBody: "Valvonta vahvistaa, että palvelu on palautunut.",
    maintenanceStartBody: "Suunniteltu huolto on käynnissä.",
    maintenanceEndBody: "Suunniteltu huolto on valmis.",
    maintenanceReminderBody: "Muistutus: suunniteltu huolto alkaa {time}.",
    maintenanceCancelledBody: "Tämä huolto on peruttu.",
    incidentCreatedBody: "Tapaus luotu: {name}",
    componentRemovedBody: "Tämä komponentti poistettiin tilasivulta.",
  },
  fr: {
    autoOutageTitle: "{component} connaît une panne",
    autoOutageBody: "La surveillance a détecté un problème de disponibilité.",
    recoveryBody: "La surveillance confirme que le service est rétabli.",
    maintenanceStartBody: "La maintenance planifiée est en cours.",
    maintenanceEndBody: "La maintenance planifiée est terminée.",
    maintenanceReminderBody: "Rappel : la maintenance planifiée commence {time}.",
    maintenanceCancelledBody: "Cette maintenance a été annulée.",
    incidentCreatedBody: "Incident créé : {name}",
    componentRemovedBody: "Ce composant a été retiré de la page de statut.",
  },
  hi: {
    autoOutageTitle: "{component} में आउटेज आ रहा है",
    autoOutageBody: "मॉनिटरिंग ने उपलब्धता की समस्या का पता लगाया।",
    recoveryBody: "मॉनिटरिंग पुष्टि करती है कि सेवा बहाल हो गई है।",
    maintenanceStartBody: "निर्धारित रखरखाव जारी है।",
    maintenanceEndBody: "निर्धारित रखरखाव पूरा हुआ।",
    maintenanceReminderBody: "रिमाइंडर: निर्धारित रखरखाव {time} शुरू होगा।",
    maintenanceCancelledBody: "यह रखरखाव रद्द कर दिया गया है।",
    incidentCreatedBody: "घटना बनाई गई: {name}",
    componentRemovedBody: "यह घटक स्थिति पृष्ठ से हटा दिया गया है।",
  },
  hr: {
    autoOutageTitle: "{component} ima prekid rada",
    autoOutageBody: "Nadzor je otkrio problem s dostupnošću.",
    recoveryBody: "Nadzor potvrđuje da je usluga obnovljena.",
    maintenanceStartBody: "Planirano održavanje je u tijeku.",
    maintenanceEndBody: "Planirano održavanje je dovršeno.",
    maintenanceReminderBody: "Podsjetnik: planirano održavanje počinje {time}.",
    maintenanceCancelledBody: "Ovo održavanje je otkazano.",
    incidentCreatedBody: "Incident stvoren: {name}",
    componentRemovedBody: "Ova je komponenta uklonjena sa stranice statusa.",
  },
  hu: {
    autoOutageTitle: "{component} kimaradást tapasztal",
    autoOutageBody: "A megfigyelés elérhetőségi problémát észlelt.",
    recoveryBody: "A megfigyelés megerősíti, hogy a szolgáltatás helyreállt.",
    maintenanceStartBody: "Az ütemezett karbantartás folyamatban van.",
    maintenanceEndBody: "Az ütemezett karbantartás befejeződött.",
    maintenanceReminderBody: "Emlékeztető: az ütemezett karbantartás {time} kezdődik.",
    maintenanceCancelledBody: "Ezt a karbantartást lemondták.",
    incidentCreatedBody: "Incidens létrehozva: {name}",
    componentRemovedBody: "Ezt az összetevőt eltávolították az állapotoldalról.",
  },
  it: {
    autoOutageTitle: "{component} sta subendo un'interruzione",
    autoOutageBody: "Il monitoraggio ha rilevato un problema di disponibilità.",
    recoveryBody: "Il monitoraggio conferma che il servizio è stato ripristinato.",
    maintenanceStartBody: "La manutenzione programmata è in corso.",
    maintenanceEndBody: "La manutenzione programmata è completata.",
    maintenanceReminderBody: "Promemoria: la manutenzione programmata inizia {time}.",
    maintenanceCancelledBody: "Questa manutenzione è stata annullata.",
    incidentCreatedBody: "Incidente creato: {name}",
    componentRemovedBody: "Questo componente è stato rimosso dalla pagina di stato.",
  },
  ja: {
    autoOutageTitle: "{component} で障害が発生しています",
    autoOutageBody: "監視により可用性の問題が検出されました。",
    recoveryBody: "監視により、サービスが復旧したことを確認しました。",
    maintenanceStartBody: "定期メンテナンスを実施中です。",
    maintenanceEndBody: "定期メンテナンスが完了しました。",
    maintenanceReminderBody: "お知らせ: 定期メンテナンスは{time}に開始します。",
    maintenanceCancelledBody: "このメンテナンスはキャンセルされました。",
    incidentCreatedBody: "インシデントを作成しました: {name}",
    componentRemovedBody: "このコンポーネントはステータスページから削除されました。",
  },
  ko: {
    autoOutageTitle: "{component}에 장애가 발생했습니다",
    autoOutageBody: "모니터링에서 가용성 문제가 감지되었습니다.",
    recoveryBody: "모니터링에서 서비스가 복구되었음을 확인했습니다.",
    maintenanceStartBody: "예정된 유지보수가 진행 중입니다.",
    maintenanceEndBody: "예정된 유지보수가 완료되었습니다.",
    maintenanceReminderBody: "알림: 예정된 유지보수가 {time}에 시작됩니다.",
    maintenanceCancelledBody: "이 유지보수는 취소되었습니다.",
    incidentCreatedBody: "인시던트 생성됨: {name}",
    componentRemovedBody: "이 구성 요소는 상태 페이지에서 제거되었습니다.",
  },
  nl: {
    autoOutageTitle: "{component} ondervindt een storing",
    autoOutageBody: "Monitoring heeft een beschikbaarheidsprobleem gedetecteerd.",
    recoveryBody: "Monitoring bevestigt dat de dienst is hersteld.",
    maintenanceStartBody: "Gepland onderhoud is bezig.",
    maintenanceEndBody: "Gepland onderhoud is voltooid.",
    maintenanceReminderBody: "Herinnering: het geplande onderhoud begint {time}.",
    maintenanceCancelledBody: "Dit onderhoud is geannuleerd.",
    incidentCreatedBody: "Incident aangemaakt: {name}",
    componentRemovedBody: "Dit onderdeel is van de statuspagina verwijderd.",
  },
  no: {
    autoOutageTitle: "{component} opplever en driftsforstyrrelse",
    autoOutageBody: "Overvåkingen oppdaget et tilgjengelighetsproblem.",
    recoveryBody: "Overvåkingen bekrefter at tjenesten er gjenopprettet.",
    maintenanceStartBody: "Planlagt vedlikehold pågår.",
    maintenanceEndBody: "Planlagt vedlikehold er fullført.",
    maintenanceReminderBody: "Påminnelse: planlagt vedlikehold starter {time}.",
    maintenanceCancelledBody: "Dette vedlikeholdet er avlyst.",
    incidentCreatedBody: "Hendelse opprettet: {name}",
    componentRemovedBody: "Denne komponenten er fjernet fra statussiden.",
  },
  pl: {
    autoOutageTitle: "{component} ma awarię",
    autoOutageBody: "Monitorowanie wykryło problem z dostępnością.",
    recoveryBody: "Monitorowanie potwierdza, że usługa została przywrócona.",
    maintenanceStartBody: "Trwa zaplanowana konserwacja.",
    maintenanceEndBody: "Zaplanowana konserwacja została zakończona.",
    maintenanceReminderBody: "Przypomnienie: zaplanowana konserwacja rozpocznie się {time}.",
    maintenanceCancelledBody: "Ta konserwacja została anulowana.",
    incidentCreatedBody: "Utworzono incydent: {name}",
    componentRemovedBody: "Ten komponent został usunięty ze strony statusu.",
  },
  pt: {
    autoOutageTitle: "{component} está passando por uma interrupção",
    autoOutageBody: "O monitoramento detectou um problema de disponibilidade.",
    recoveryBody: "O monitoramento confirma que o serviço foi recuperado.",
    maintenanceStartBody: "A manutenção programada está em andamento.",
    maintenanceEndBody: "A manutenção programada foi concluída.",
    maintenanceReminderBody: "Lembrete: a manutenção programada começa {time}.",
    maintenanceCancelledBody: "Esta manutenção foi cancelada.",
    incidentCreatedBody: "Incidente criado: {name}",
    componentRemovedBody: "Este componente foi removido da página de status.",
  },
  ro: {
    autoOutageTitle: "{component} se confruntă cu o întrerupere",
    autoOutageBody: "Monitorizarea a detectat o problemă de disponibilitate.",
    recoveryBody: "Monitorizarea confirmă că serviciul a fost restabilit.",
    maintenanceStartBody: "Întreținerea programată este în curs.",
    maintenanceEndBody: "Întreținerea programată s-a încheiat.",
    maintenanceReminderBody: "Memento: întreținerea programată începe {time}.",
    maintenanceCancelledBody: "Această mentenanță a fost anulată.",
    incidentCreatedBody: "Incident creat: {name}",
    componentRemovedBody: "Această componentă a fost eliminată de pe pagina de stare.",
  },
  ru: {
    autoOutageTitle: "{component}: наблюдается сбой",
    autoOutageBody: "Мониторинг обнаружил проблему с доступностью.",
    recoveryBody: "Мониторинг подтверждает, что сервис восстановлен.",
    maintenanceStartBody: "Идёт плановое техническое обслуживание.",
    maintenanceEndBody: "Плановое техническое обслуживание завершено.",
    maintenanceReminderBody: "Напоминание: плановое техническое обслуживание начнётся {time}.",
    maintenanceCancelledBody: "Эти технические работы отменены.",
    incidentCreatedBody: "Инцидент создан: {name}",
    componentRemovedBody: "Этот компонент удалён со страницы статуса.",
  },
  sv: {
    autoOutageTitle: "{component} har en driftstörning",
    autoOutageBody: "Övervakningen upptäckte ett tillgänglighetsproblem.",
    recoveryBody: "Övervakningen bekräftar att tjänsten är återställd.",
    maintenanceStartBody: "Planerat underhåll pågår.",
    maintenanceEndBody: "Planerat underhåll är slutfört.",
    maintenanceReminderBody: "Påminnelse: det planerade underhållet börjar {time}.",
    maintenanceCancelledBody: "Det här underhållet har ställts in.",
    incidentCreatedBody: "Incident skapad: {name}",
    componentRemovedBody: "Den här komponenten har tagits bort från statussidan.",
  },
  tr: {
    autoOutageTitle: "{component} kesinti yaşıyor",
    autoOutageBody: "İzleme bir kullanılabilirlik sorunu tespit etti.",
    recoveryBody: "İzleme, hizmetin geri geldiğini doğruluyor.",
    maintenanceStartBody: "Planlı bakım sürüyor.",
    maintenanceEndBody: "Planlı bakım tamamlandı.",
    maintenanceReminderBody: "Hatırlatma: planlı bakım {time} başlayacak.",
    maintenanceCancelledBody: "Bu bakım iptal edildi.",
    incidentCreatedBody: "Olay oluşturuldu: {name}",
    componentRemovedBody: "Bu bileşen durum sayfasından kaldırıldı.",
  },
  uk: {
    autoOutageTitle: "{component}: спостерігається збій",
    autoOutageBody: "Моніторинг виявив проблему з доступністю.",
    recoveryBody: "Моніторинг підтверджує, що сервіс відновлено.",
    maintenanceStartBody: "Триває планове технічне обслуговування.",
    maintenanceEndBody: "Планове технічне обслуговування завершено.",
    maintenanceReminderBody: "Нагадування: планове технічне обслуговування розпочнеться {time}.",
    maintenanceCancelledBody: "Ці технічні роботи скасовано.",
    incidentCreatedBody: "Інцидент створено: {name}",
    componentRemovedBody: "Цей компонент видалено зі сторінки статусу.",
  },
  zh: {
    autoOutageTitle: "{component} 正在发生故障",
    autoOutageBody: "监控检测到可用性问题。",
    recoveryBody: "监控确认服务已恢复。",
    maintenanceStartBody: "计划维护正在进行中。",
    maintenanceEndBody: "计划维护已完成。",
    maintenanceReminderBody: "提醒：计划维护将于{time}开始。",
    maintenanceCancelledBody: "此维护已取消。",
    incidentCreatedBody: "已创建事件：{name}",
    componentRemovedBody: "此组件已从状态页面中移除。",
  },
};

export function formatSystemMessage(
  template: string,
  values: Record<string, string>,
): string {
  return Object.entries(values).reduce(
    (message, [key, value]) => message.split(`{${key}}`).join(value),
    template,
  );
}

/** The first update of a post nobody wrote text for: a scheduled post is maintenance, not an incident. */
export function postCreatedBody(language: string, name: string, scheduled: boolean): string {
  return scheduled
    ? `${getTranslations(language).scheduledMaintenance}: ${name}`
    : formatSystemMessage(getSystemMessages(language).incidentCreatedBody, { name });
}

/** Every language's rendering of that message for a name (older maintenance posts used the incident one), to recognise an untouched one. */
export function postCreatedBodies(name: string): Map<string, string> {
  return new Map(
    Object.keys(SYSTEM_MESSAGES).flatMap((language) =>
      [false, true].map((scheduled): [string, string] => [postCreatedBody(language, name, scheduled), language])),
  );
}

/** Falls back to English for unknown or regional language codes. */
export function getSystemMessages(language: string): StatusPageSystemMessages {
  const normalized = language.split("-")[0]?.toLowerCase() ?? "";
  return (
    SYSTEM_MESSAGES[normalized as SupportedLanguage] ?? SYSTEM_MESSAGES.en
  );
}

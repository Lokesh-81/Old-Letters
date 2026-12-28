export type DashboardLanguage='en'|'te'|'hi';
export const dashboardLabels:Record<DashboardLanguage,Record<string,string>>={
  en:{overview:'Overview',sent:'Sent Letters',received:'Received Letters','pen-pal':'Pen Pal','open-when':'Open When',calendar:'Calendar',drafts:'Drafts',payments:'Payments',settings:'Settings',legal:'Legal'},
  te:{overview:'అవలోకనం',sent:'పంపిన ఉత్తరాలు',received:'అందిన ఉత్తరాలు','pen-pal':'ఉత్తర మిత్రులు','open-when':'ఎప్పుడు తెరవాలి',calendar:'క్యాలెండర్',drafts:'చిత్తుప్రతులు',payments:'చెల్లింపులు',settings:'సెట్టింగులు',legal:'చట్టపరమైన సమాచారం'},
  hi:{overview:'अवलोकन',sent:'भेजे गए पत्र',received:'प्राप्त पत्र','pen-pal':'पत्र मित्र','open-when':'कब खोलें',calendar:'कैलेंडर',drafts:'मसौदे',payments:'भुगतान',settings:'सेटिंग्स',legal:'कानूनी जानकारी'}
};
export function readDashboardLanguage():DashboardLanguage{try{const lang=localStorage.getItem('oldletters-dashboard-language');return lang==='te'||lang==='hi'?lang:'en'}catch{return 'en'}}

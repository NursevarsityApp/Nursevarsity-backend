export const sanitizeInput = (value) => {
    if (value === null || value === undefined) return '';
    const strValue = String(value);
  
    return strValue
      .replace(/<[^>]*>/g, '')
      .replace(/\b(SELECT|INSERT|DELETE|UPDATE|DROP|UNION|ALTER|CREATE|REPLACE|TRUNCATE)\b/gi, '')
      .replace(/--/g, '')
      .replace(/;/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  };
  
  export const validateName = (name) => {
    const regex = /^[A-Za-z\s'-]{2,50}$/;
    return regex.test(name.trim());
  };
  
  export const validateEmail = (email) => {
    const basicRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!basicRegex.test(email)) return false;
    
    const unsafeChars = /[<>#*(){}[\]]/;
    if (unsafeChars.test(email)) return false;
    
    return true;
  };
  
  const strongPasswordRegex =
    /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
  
  export const validatePassword = (password) => {
    return strongPasswordRegex.test(password);
  };
  
  export const validateMobile = (mobile) => {
    return /^[0-9]{7,15}$/.test(mobile.trim());
  };
  
  export const validateBio = (bio) => {
    if (!bio) return true;
    const sanitizedBio = sanitizeInput(bio.trim());
    return sanitizedBio.length <= 300;
  };
  
  export const validateTripName = (tripName) => {
    const regex = /^[A-Za-z0-9\s,'-]{2,100}$/; 
    return regex.test(tripName.trim());
  };
  
  export const validateTripDescription = (desc) => {
    const cleanDesc = desc.trim();
    return cleanDesc.length >= 1 && cleanDesc.length <= 1000;
  };
  
  const stripHtmlOnly = (input) => {
    if (!input) return "";
    return String(input)
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<\/?[^>]+>/g, "");
  };
  
  export const validateListField = (field) => {
    if (!field) return false;
  
    if (Array.isArray(field)) {
      return field.every(item => {
        const clean = stripHtmlOnly(item).trim();
        return clean.length > 0;
      });
    }
  
    const clean = stripHtmlOnly(field).trim();
    return clean.length > 0;
  };
  